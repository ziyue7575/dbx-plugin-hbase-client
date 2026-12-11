# DBX HBase 管理工具

面向 DBX 的中文 HBase 插件。Java 后端使用 Apache HBase 1.2.12 客户端，通过 ZooKeeper 发现集群，在 DBX 工作台内浏览和管理 HBase。

## 安装和连接

1. 在 DBX「插件中心 → 设置」开启「允许安装未签名开发包」，选择 `dist/io.github.ziyue7575.hbase-0.2.2-windows-x64.dbxp` 安装。
2. 在 DBX 新建 **HBase (1.x)** 连接，填写 ZooKeeper 主机、端口和 HBase 的 ZNode。默认端口为 `2181`，默认 ZNode 为 `/hbase`。多个 ZooKeeper 节点可使用逗号分隔的主机名或 IPv4 地址。
3. 测试并打开连接，从连接进入 HBase 管理工作台。HBase 客户端还需要直连 ZooKeeper 返回的 Master 和 RegionServer 地址。

连接类型面向采用简单认证的 HBase 1.x 集群。不同次版本及厂商发行版的实际兼容性以联调结果为准。Kerberos 和完整集群 SSH 转发尚未接入。

## 工作台操作

- 顶部下拉选择表后会自动扫描。列族结构显示最大版本数及 TTL。网格展示当前浏览会话发现的字段，缺值留空。HBase 的列名来自实际数据，可用「添加列」手动补入尚未发现的列。
- 支持行键范围、列族、每页行数和多条件筛选。匹配支持全部或任一条件，日期条件使用毫秒时间戳。一次筛选扫描有工作量上限，把未处理的范围留给下一页。
- 拖动表头右边缘可调宽，点击排序图标在当前页切换升降序。「展示」可勾选要看的列，至少保留一列。双击只读单元格可打开详情，详情可切换解码格式并查看单元格历史版本。
- 启用「允许写入与表管理」后，可添加行和列、双击编辑、暂存后保存，或删除选中的行和单元格。选中行键或单元格可复制。还可创建表、添加列族、清空表或删除表。清空及删除表需输入完整表名确认。
- 如果清空或删除表失败，先刷新并检查表状态。操作可能已经将表停用，请按集群管理流程处理。

## 构建

使用 JDK 21、Maven、当前平台的 Rust 工具链、Node.js 和 PowerShell 7。在项目目录运行以下命令。

```powershell
.\build.ps1 -JdkBin 'D:\software\jdk-21\bin'
```

构建脚本用 Maven 生成 `lib/hbase-client.jar`，其中包含 HBase 客户端、协议及运行依赖。`lib/hbase-rpc.jar` 提供 DBX JSON-RPC 与 HBase 客户端之间的桥接。后端会查找 DBX 自带的 JRE 21，其次查找 `JAVA_HOME` 和 `PATH`。可通过 `HBASE_JAVA_HOME` 优先指定 JDK 或 JRE 21 根目录。

## GitHub Actions

- **打包 HBase 插件（全平台）** 支持手动运行，分别生成 Windows、macOS 和 Linux 的 x64、ARM64 安装包。发布与 `manifest.json` 版本一致的 GitHub Release（例如 `v0.2.2`）也会触发构建，并在六个平台均通过校验后上传 Release 附件。
- **打包 HBase 插件（Windows x64）** 支持手动运行，仅生成 Windows x64 安装包。

手动运行后，可在 Actions 运行记录的 Artifacts 区域下载 `.dbxp` 及其元数据。各平台的任务会检查二进制架构、安装包完整性和 JRE 21 后端握手。
