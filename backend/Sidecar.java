package local.hbase;

import java.io.*;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.regex.Pattern;
import org.apache.hadoop.conf.Configuration;
import org.apache.hadoop.hbase.*;
import org.apache.hadoop.hbase.client.*;
import org.apache.hadoop.hbase.util.Bytes;
import org.apache.htrace.fasterxml.jackson.core.JsonProcessingException;
import org.apache.htrace.fasterxml.jackson.databind.JsonNode;
import org.apache.htrace.fasterxml.jackson.databind.ObjectMapper;
import org.apache.htrace.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.log4j.BasicConfigurator;
import org.apache.log4j.ConsoleAppender;
import org.apache.log4j.Level;
import org.apache.log4j.Logger;
import org.apache.log4j.PatternLayout;

// 实现计划
// 1. 实现 DBX 握手和连接生命周期。
// 2. 通过 HBase 客户端执行表管理与有界数据扫描。
public final class Sidecar {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final Pattern HOSTS = Pattern.compile("[A-Za-z0-9_.-]+(,[A-Za-z0-9_.-]+)*");
    private static final int MAX_SCAN_ROWS = 1000;
    private static final int PAGE_BYTES = 768 * 1024;
    private final Map<String, Session> sessions = new HashMap<>();

    public static void main(String[] args) throws IOException {
        PrintStream protocol = System.out;
        System.setOut(System.err);
        BasicConfigurator.configure(new ConsoleAppender(new PatternLayout("%p %c: %m%n"), "System.err"));
        Logger.getRootLogger().setLevel(Level.ERROR);
        initializeLegacyClassSize();
        Sidecar sidecar = new Sidecar();
        try (BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = input.readLine()) != null) {
                if (line.trim().isEmpty()) continue;
                ObjectNode reply = sidecar.respond(line);
                if (reply != null) {
                    protocol.write(JSON.writeValueAsBytes(reply));
                    protocol.write('\n');
                    protocol.flush();
                    if (protocol.checkError()) return;
                }
            }
        } finally {
            for (Session session : sidecar.sessions.values()) {
                try {
                    session.close();
                } catch (IOException ignored) {
                    // 继续释放其他连接。
                }
            }
        }
    }

    static void initializeLegacyClassSize() {
        String version = System.getProperty("java.version");
        try {
            // HBase 1.2 的 ClassSize 只接受旧版版本号格式，并据此判断是否为 JDK 7。
            // 在创建任何 HBase 线程前按 JDK 8 分支初始化，随后恢复真实版本号。
            System.setProperty("java.version", "1.8.0");
            Class.forName("org.apache.hadoop.hbase.util.ClassSize");
        } catch (ClassNotFoundException e) {
            throw new IllegalStateException("HBase 客户端缺少 ClassSize。", e);
        } finally {
            System.setProperty("java.version", version);
        }
    }

    private ObjectNode respond(String line) {
        ObjectNode reply = JSON.createObjectNode().put("jsonrpc", "2.0");
        reply.putNull("id");
        String method = "";
        try {
            JsonNode request = JSON.readTree(line);
            if (!request.isObject() || !"2.0".equals(request.path("jsonrpc").asText()) || !request.path("method").isTextual()) {
                return error(reply, -32600, "无效的 JSON-RPC 请求。");
            }
            method = request.path("method").asText();
            if (!request.has("id")) return null;
            reply.set("id", request.get("id"));
            reply.set("result", dispatch(method, request.path("params")));
            return reply;
        } catch (JsonProcessingException e) {
            return error(reply, -32700, "无法解析 JSON-RPC 请求。");
        } catch (RpcError e) {
            return error(reply, e.code, e.getMessage());
        } catch (IllegalArgumentException e) {
            return error(reply, -32602, "请求参数无效，请检查表名、列族或数据格式。");
        } catch (Exception e) {
            String action = method.startsWith("table/") || method.startsWith("cell/")
                    ? "操作失败，请刷新状态后再决定是否重试。"
                    : "HBase 请求失败，请检查节点地址、网络、权限及 HBase 版本。";
            return error(reply, -32000, action + " (" + e.getClass().getSimpleName() + ")");
        }
    }

    private JsonNode dispatch(String method, JsonNode params) throws IOException {
        switch (method) {
            case "plugin/initialize":
                JsonNode versions = params.path("host").path("protocolVersions");
                for (JsonNode version : versions) {
                    if (version.isIntegralNumber() && version.intValue() == 1) {
                        ObjectNode response = JSON.createObjectNode().put("protocolVersion", 1);
                        response.putArray("capabilities");
                        response.putObject("plugin").put("id", "io.github.ziyue7575.hbase").put("version", "0.2.2");
                        return response;
                    }
                }
                throw new RpcError(-32602, "DBX 与插件没有共同支持的协议版本。");
            case "plugin/ping":
                return success();
            case "connection/test":
                try (Session session = open(params); Admin admin = session.connection.getAdmin()) {
                    admin.listTableNames();
                    return success().put("message", "已连接到 HBase 集群。");
                }
            case "connection/connect":
                return connect(params);
            case "connection/disconnect":
                JsonNode connection = params.path("connection");
                String id = connection.path("id").asText(params.path("connectionId").asText(""));
                Session released = sessions.remove(id);
                if (released != null) released.close();
                return success();
            case "hbase/tables":
            case "table/describe":
            case "table/scan":
            case "row/detail":
            case "row/save":
            case "row/delete":
            case "table/create":
            case "table/addFamily":
            case "table/truncate":
            case "table/drop":
            case "cell/put":
            case "cell/delete":
                return execute(method, params);
            default:
                throw new RpcError(-32601, "未实现的 RPC 方法。");
        }
    }

    private ObjectNode connect(JsonNode params) throws IOException {
        String id = required(params.path("connection"), "id");
        Session candidate = open(params);
        Session existing = sessions.get(id);
        if (existing != null && existing.matches(candidate) && !existing.connection.isClosed()) {
            candidate.close();
            return success();
        }
        try (Admin admin = candidate.connection.getAdmin()) {
            admin.listTableNames();
        } catch (IOException | RuntimeException failure) {
            try {
                candidate.close();
            } catch (IOException closeFailure) {
                failure.addSuppressed(closeFailure);
            }
            throw failure;
        }
        Session previous = sessions.put(id, candidate);
        if (previous != null) {
            try {
                previous.close();
            } catch (IOException failure) {
                Logger.getLogger(Sidecar.class).error("关闭已替换的 HBase 连接失败。");
            }
        }
        return success();
    }

    private Session open(JsonNode params) throws IOException {
        JsonNode connection = params.path("connection");
        JsonNode config = connection.path("external_config");
        JsonNode runtime = params.path("runtime");
        String host = runtime.path("host").asText(connection.path("host").asText("")).trim();
        String quorum = config.path("quorum").asText("").replaceAll("\\s+", "");
        int originalPort = connection.path("port").asInt(2181);
        int port = runtime.path("port").asInt(originalPort);
        String originalHost = connection.path("host").asText("").trim();
        if (!quorum.isEmpty() && host.equals(originalHost) && port == originalPort) host = quorum;
        String znode = config.path("znode").asText("/hbase").trim();
        if (!HOSTS.matcher(host).matches() || port < 1 || port > 65535 || !znode.startsWith("/")
                || znode.length() > 256) {
            throw new RpcError(-32602, "请检查 ZooKeeper 主机、端口和 HBase ZNode。");
        }
        boolean writable = config.path("enable_writes").asBoolean(false)
                && !connection.path("read_only").asBoolean(false)
                && !connection.path("readOnly").asBoolean(false);
        Configuration hbase = HBaseConfiguration.create();
        hbase.set("hbase.zookeeper.quorum", host);
        hbase.setInt("hbase.zookeeper.property.clientPort", port);
        hbase.set("zookeeper.znode.parent", znode);
        hbase.setInt("zookeeper.session.timeout", 6000);
        hbase.setInt("zookeeper.recovery.retry", 0);
        hbase.setInt("hbase.client.retries.number", 1);
        hbase.setInt("hbase.rpc.timeout", 6000);
        hbase.setInt("hbase.client.operation.timeout", 8000);
        hbase.setInt("hbase.client.scanner.timeout.period", 8000);
        hbase.setInt("hbase.client.sync.wait.timeout.msec", 15000);
        return new Session(ConnectionFactory.createConnection(hbase), host, port, znode, writable);
    }

    private JsonNode execute(String method, JsonNode params) throws IOException {
        Session session = sessions.get(required(params, "connectionId"));
        if (session == null) throw new RpcError(-32001, "请先在 DBX 中打开或重新连接 HBase。");
        if ("hbase/tables".equals(method)) {
            try (Admin admin = session.connection.getAdmin()) {
                ObjectNode reply = JSON.createObjectNode().put("writable", session.writable);
                TableName[] names = admin.listTableNames();
                Arrays.sort(names);
                for (TableName name : names) reply.withArray("tables").add(name.getNameAsString());
                reply.withArray("tables");
                return reply;
            }
        }
        TableName tableName = TableName.valueOf(required(params, "table"));
        switch (method) {
            case "table/describe":
                try (Admin admin = session.connection.getAdmin()) {
                    ObjectNode reply = JSON.createObjectNode().put("enabled", admin.isTableEnabled(tableName));
                    for (HColumnDescriptor family : admin.getTableDescriptor(tableName).getColumnFamilies()) {
                        reply.withArray("families").addObject().put("name", family.getNameAsString())
                                .put("versions", family.getMaxVersions()).put("ttl", family.getTimeToLive());
                    }
                    reply.withArray("families");
                    return reply;
                }
            case "table/scan":
                return scan(session, tableName, params);
            case "row/detail":
                return detail(session, tableName, params);
            default:
                if (!session.writable || tableName.isSystemTable()) {
                    throw new RpcError(-32003, "当前连接或系统表禁止写入。");
                }
                if (method.startsWith("cell/")) return mutateCell(session, tableName, method, params);
                if (method.startsWith("row/")) return mutateRow(session, tableName, method, params);
                return mutateTable(session, tableName, method, params);
        }
    }

    private JsonNode scan(Session session, TableName tableName, JsonNode params) throws IOException {
        int limit = params.path("limit").asInt(25);
        if (limit < 1 || limit > 50) throw new RpcError(-32602, "每页行数必须为 1～50。");
        byte[] start = bytes(params, "start");
        byte[] stop = bytes(params, "stop");
        String after = params.path("after").asText("");
        if (!after.isEmpty()) {
            byte[] prior = decodeHex(after);
            start = Arrays.copyOf(prior, prior.length + 1);
        }
        Scan scan = new Scan();
        scan.setCaching(Math.min(limit, 16));
        scan.setCacheBlocks(false);
        scan.setMaxResultSize(1024 * 1024);
        scan.setStartRow(start);
        scan.setStopRow(stop);
        String family = params.path("family").asText("");
        List<Condition> conditions = conditions(params.path("filters"));
        boolean matchAny = params.path("match").asText("all").equals("any");
        if (!family.isEmpty()) {
            scan.addFamily(Bytes.toBytes(family));
            for (Condition condition : conditions) scan.addFamily(condition.family);
        }
        ObjectNode reply = JSON.createObjectNode();
        var rows = reply.putArray("rows");
        byte[] last = null;
        int pageBytes = 0;
        long started = System.nanoTime();
        try (Table table = session.connection.getTable(tableName); ResultScanner scanner = table.getScanner(scan)) {
            for (int index = 0; index <= MAX_SCAN_ROWS; index++) {
                Result result = scanner.next();
                if (result == null) break;
                if (index == MAX_SCAN_ROWS || rows.size() == limit
                        || (last != null && System.nanoTime() - started >= 12_000_000_000L)) {
                    reply.put("next", hex(last, 0, last.length));
                    break;
                }
                if (!matches(result, conditions, matchAny)) {
                    last = result.getRow();
                    continue;
                }
                ObjectNode row = toRow(result, family, 384, PAGE_BYTES - pageBytes);
                if (row.path("cellCount").asInt() == 0) {
                    last = result.getRow();
                    continue;
                }
                int size = JSON.writeValueAsBytes(row).length;
                if ((row.path("clipped").asBoolean() || pageBytes + size > PAGE_BYTES) && rows.size() > 0) {
                    reply.put("next", hex(last, 0, last.length));
                    break;
                }
                last = result.getRow();
                rows.add(row);
                pageBytes += size;
            }
        }
        return reply;
    }

    private ObjectNode toRow(Result result, String family, int valueLimit, int budget) throws IOException {
        ObjectNode row = JSON.createObjectNode();
        var cells = row.putArray("cells");
        if (result.isEmpty()) return row.put("cellCount", 0);
        byte[] key = result.getRow();
        row.put("key", Bytes.toStringBinary(key)).put("keyHex", hex(key, 0, key.length));
        int count = 0;
        boolean clipped = false;
        for (Cell cell : result.rawCells()) {
            String cellFamily = Bytes.toString(CellUtil.cloneFamily(cell));
            if (!family.isEmpty() && !family.equals(cellFamily)) continue;
            count++;
            if (clipped) continue;
            byte[] qualifier = CellUtil.cloneQualifier(cell);
            int length = Math.min(cell.getValueLength(), valueLimit);
            int offset = cell.getValueOffset();
            String data = Base64.getEncoder().encodeToString(Arrays.copyOfRange(cell.getValueArray(), offset, offset + length));
            ObjectNode entry = JSON.createObjectNode().put("family", cellFamily)
                    .put("qualifier", Bytes.toStringBinary(qualifier))
                    .put("qualifierHex", hex(qualifier, 0, qualifier.length))
                    .put("data", data).put("bytes", cell.getValueLength()).put("timestamp", cell.getTimestamp());
            budget -= JSON.writeValueAsBytes(entry).length + 1;
            if (budget < 0) clipped = true;
            else cells.add(entry);
        }
        return row.put("cellCount", count).put("clipped", clipped);
    }

    private JsonNode detail(Session session, TableName name, JsonNode params) throws IOException {
        Get get = new Get(requiredBytes(params, "key"));
        String family = params.path("family").asText("");
        if (!family.isEmpty()) {
            get.addColumn(Bytes.toBytes(family), bytes(params, "qualifier"));
            get.setMaxVersions(20);
        }
        try (Table table = session.connection.getTable(name)) {
            return toRow(table.get(get), "", 64 * 1024, PAGE_BYTES);
        }
    }

    private JsonNode mutateRow(Session session, TableName name, String method, JsonNode params) throws IOException {
        byte[] key = requiredBytes(params, "key");
        try (Table table = session.connection.getTable(name)) {
            if ("row/delete".equals(method)) {
                if (!params.path("confirmed").asBoolean(false)) throw new RpcError(-32602, "请确认删除整行。");
                table.delete(new Delete(key));
            } else {
                JsonNode changes = params.path("changes");
                if (!changes.isArray() || changes.size() == 0 || changes.size() > 256) {
                    throw new RpcError(-32602, "单次保存需包含 1～256 项单元格修改。");
                }
                Put put = new Put(key);
                for (JsonNode change : changes) {
                    byte[] family = Bytes.toBytes(required(change, "family"));
                    if (!change.path("qualifier").isTextual() || !change.path("value").isTextual()) {
                        throw new RpcError(-32602, "请提供列名和单元格值。");
                    }
                    put.addColumn(family, bytes(change, "qualifier"), bytes(change, "value"));
                }
                table.put(put);
            }
        }
        return success();
    }

    private static List<Condition> conditions(JsonNode input) {
        if (input.isMissingNode()) return List.of();
        if (!input.isArray() || input.size() > 20) throw new RpcError(-32602, "最多可设置 20 条筛选条件。");
        List<Condition> conditions = new ArrayList<>();
        for (JsonNode item : input) {
            String operator = required(item, "operator");
            if (!Set.of("eq", "ne", "lt", "le", "gt", "ge").contains(operator)) {
                throw new RpcError(-32602, "筛选比较条件无效。");
            }
            String type = required(item, "type");
            String value = item.path("value").asText("");
            Object expected;
            try {
                expected = switch (type) {
                    case "text" -> value.getBytes(StandardCharsets.UTF_8);
                    case "hex" -> decodeHex(value);
                    case "short" -> (long) Short.parseShort(value);
                    case "int" -> (long) Integer.parseInt(value);
                    case "long", "date" -> Long.parseLong(value);
                    case "float" -> (double) Float.parseFloat(value);
                    case "double" -> Double.parseDouble(value);
                    case "boolean" -> {
                        if (!"true".equalsIgnoreCase(value) && !"false".equalsIgnoreCase(value)) throw new IllegalArgumentException();
                        yield Boolean.parseBoolean(value);
                    }
                    default -> throw new IllegalArgumentException();
                };
            } catch (IllegalArgumentException e) {
                throw new RpcError(-32602, "筛选值与数据类型不匹配。日期按毫秒时间戳输入。");
            }
            conditions.add(new Condition(Bytes.toBytes(required(item, "family")), bytes(item, "qualifier"), type, operator, expected));
        }
        return conditions;
    }

    private static boolean matches(Result result, List<Condition> conditions, boolean matchAny) {
        if (conditions.isEmpty()) return true;
        for (Condition condition : conditions) {
            Cell cell = result.getColumnLatestCell(condition.family, condition.qualifier);
            boolean matched = cell != null && condition.matches(CellUtil.cloneValue(cell));
            if (matched == matchAny) return matchAny;
        }
        return !matchAny;
    }

    private record Condition(byte[] family, byte[] qualifier, String type, String operator, Object expected) {
        boolean matches(byte[] value) {
            ByteBuffer buffer = ByteBuffer.wrap(value);
            Integer comparison = switch (type) {
                case "text", "hex" -> Bytes.compareTo(value, (byte[]) expected);
                case "short" -> value.length == 2 ? Long.compare(buffer.getShort(), (long) expected) : null;
                case "int" -> value.length == 4 ? Long.compare(buffer.getInt(), (long) expected) : null;
                case "long", "date" -> value.length == 8 ? Long.compare(buffer.getLong(), (long) expected) : null;
                case "float" -> value.length == 4 ? Double.compare(buffer.getFloat(), (double) expected) : null;
                case "double" -> value.length == 8 ? Double.compare(buffer.getDouble(), (double) expected) : null;
                case "boolean" -> value.length == 1 ? Boolean.compare(value[0] != 0, (boolean) expected) : null;
                default -> null;
            };
            return comparison != null && switch (operator) {
                case "eq" -> comparison == 0;
                case "ne" -> comparison != 0;
                case "lt" -> comparison < 0;
                case "le" -> comparison <= 0;
                case "gt" -> comparison > 0;
                case "ge" -> comparison >= 0;
                default -> false;
            };
        }
    }

    private JsonNode mutateTable(Session session, TableName name, String method, JsonNode params) throws IOException {
        try (Admin admin = session.connection.getAdmin()) {
            switch (method) {
                case "table/create":
                    HTableDescriptor descriptor = new HTableDescriptor(name);
                    JsonNode families = params.path("families");
                    if (!families.isArray() || families.size() < 1 || families.size() > 32) {
                        throw new RpcError(-32602, "请提供 1～32 个列族。");
                    }
                    for (JsonNode family : families) descriptor.addFamily(new HColumnDescriptor(family.asText()));
                    admin.createTable(descriptor);
                    break;
                case "table/addFamily":
                    admin.addColumn(name, new HColumnDescriptor(required(params, "family")));
                    break;
                case "table/truncate":
                case "table/drop":
                    if (!name.getNameAsString().equals(required(params, "confirmation"))) {
                        throw new RpcError(-32602, "请输入完整表名确认操作。");
                    }
                    if (admin.isTableEnabled(name)) admin.disableTable(name);
                    if ("table/truncate".equals(method)) admin.truncateTable(name, true);
                    else admin.deleteTable(name);
                    break;
                default:
                    throw new RpcError(-32601, "未实现的表操作。");
            }
        }
        return success();
    }

    private JsonNode mutateCell(Session session, TableName name, String method, JsonNode params) throws IOException {
        byte[] key = requiredBytes(params, "key");
        byte[] family = Bytes.toBytes(required(params, "family"));
        if (!params.path("qualifier").isTextual()) throw new RpcError(-32602, "请提供列名。");
        byte[] qualifier = bytes(params, "qualifier");
        try (Table table = session.connection.getTable(name)) {
            if ("cell/put".equals(method)) {
                if (!params.path("value").isTextual()) throw new RpcError(-32602, "请提供单元格值。");
                table.put(new Put(key).addColumn(family, qualifier, bytes(params, "value")));
            } else {
                if (!params.path("confirmed").asBoolean(false)) throw new RpcError(-32602, "请确认删除该列的所有版本。");
                table.delete(new Delete(key).addColumns(family, qualifier));
            }
        }
        return success();
    }

    private static String required(JsonNode params, String key) {
        JsonNode value = params.path(key);
        if (!value.isTextual() || value.asText().trim().isEmpty()) {
            throw new RpcError(-32602, "缺少必填字段：" + key);
        }
        return value.asText();
    }

    private static byte[] requiredBytes(JsonNode params, String key) {
        if (!params.path(key).isTextual() || params.path(key).asText().isEmpty()) {
            throw new RpcError(-32602, "缺少必填字段：" + key);
        }
        return bytes(params, key);
    }

    private static byte[] bytes(JsonNode params, String key) {
        String value = params.path(key).asText("");
        String encoding = params.path(key + "Encoding").asText("text");
        if (value.length() > 131072) throw new RpcError(-32602, "输入超出长度限制。");
        if ("text".equals(encoding)) return value.getBytes(StandardCharsets.UTF_8);
        if ("hex".equals(encoding)) return decodeHex(value);
        throw new RpcError(-32602, "不支持的字节编码。");
    }

    private static byte[] decodeHex(String value) {
        if (value.length() > 131072 || value.length() % 2 != 0) {
            throw new RpcError(-32602, "十六进制数据必须由成对的 0～9、A～F 字符组成。");
        }
        byte[] decoded = new byte[value.length() / 2];
        for (int i = 0; i < decoded.length; i++) {
            int high = hexDigit(value.charAt(i * 2));
            int low = hexDigit(value.charAt(i * 2 + 1));
            decoded[i] = (byte)((high << 4) | low);
        }
        return decoded;
    }

    private static int hexDigit(char digit) {
        int value = digit < 128 ? Character.digit(digit, 16) : -1;
        if (value < 0) throw new RpcError(-32602, "十六进制数据必须由 0～9、A～F 字符组成。");
        return value;
    }

    private static String hex(byte[] data, int offset, int length) {
        final char[] alphabet = "0123456789abcdef".toCharArray();
        StringBuilder output = new StringBuilder(length * 2);
        for (int i = offset; i < offset + length; i++) {
            output.append(alphabet[(data[i] & 255) >>> 4]).append(alphabet[data[i] & 15]);
        }
        return output.toString();
    }

    private static ObjectNode success() {
        return JSON.createObjectNode().put("success", true);
    }

    private static ObjectNode error(ObjectNode reply, int code, String message) {
        reply.putObject("error").put("code", code).put("message", message);
        return reply;
    }

    private static final class RpcError extends RuntimeException {
        final int code;

        RpcError(int code, String message) {
            super(message);
            this.code = code;
        }
    }

    private static final class Session implements Closeable {
        final Connection connection;
        final String quorum;
        final int port;
        final String znode;
        final boolean writable;

        Session(Connection connection, String quorum, int port, String znode, boolean writable) {
            this.connection = connection;
            this.quorum = quorum;
            this.port = port;
            this.znode = znode;
            this.writable = writable;
        }

        boolean matches(Session other) {
            return quorum.equals(other.quorum) && port == other.port && znode.equals(other.znode)
                    && writable == other.writable;
        }

        @Override
        public void close() throws IOException {
            connection.close();
        }
    }
}
