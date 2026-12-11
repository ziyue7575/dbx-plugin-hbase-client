// 实现计划：加载所选表、绘制字段网格，再把编辑和查询动作交给 DBX 后端。
const el = id => document.getElementById(id);
const api = window.dbxPlugin, scan = el("scan"), dialog = el("dialog"), fields = el("dialog-fields");
const text = new TextDecoder("utf-8", { fatal: true }), utf = new TextEncoder();
const types = [["text","字符串"],["hex","十六进制"],["short","短整数"],["int","整数"],["long","长整数"],["float","单精度"],["double","双精度"],["boolean","布尔值"],["date","日期"]];
const encodings = types.slice(0, 2);
const ops = [["eq","等于"],["ne","不等"],["lt","小于"],["le","小于等于"],["gt","大于"],["ge","大于等于"]];
const key = { id:"key", label:"行键" }, layouts = new Map(), drafts = new Map();
let id = "", generation = 0, busy = false, writable = false, table = "", schema, layout;
let rows = [], pageQuery, cursors = [], next = "", selected, sort, filters = [], match = "all", submit;
function make(tag, value = "", cls = "") {
  const n = document.createElement(tag); n.textContent = value; n.className = cls; return n;
}
function status(message = "", error = false) {
  el("status").textContent = message; el("status").classList.toggle("error", error);
}
function controls() {
  for (const n of document.querySelectorAll("main button, main input, main select")) n.disabled = busy || !id;
  for (const n of document.querySelectorAll("[data-writable]")) n.hidden = !writable || (n.hasAttribute("data-table") && !schema);
  for (const name of ["scan-button","filter","add-row","add-column","edit-cell","delete","save"]) el(name).disabled ||= !schema?.enabled;
  for (const name of ["detail","delete","copy"]) el(name).disabled ||= !selected;
  el("edit-cell").disabled ||= !selected?.column.family;
  el("save").disabled ||= !drafts.size;
  el("discard").disabled ||= !drafts.size;
  el("previous").disabled ||= cursors.length < 2;
  el("next").disabled ||= !next;
  el("hide").disabled ||= !selected || visible().length < 2;
  el("content").hidden = !schema;
  el("filter").textContent = filters.length ? "筛选（" + filters.length + "）" : "筛选";
}
async function action(message, work) {
  if (busy || !id) return;
  const ticket = generation, connectionId = id;
  const invoke = async (method, params = {}) => {
    const result = await api.invoke(method, {...params, connectionId}, {timeoutMs: 45000});
    if (ticket !== generation) throw new Error("连接已切换。");
    return result;
  };
  busy = true; controls(); status(message);
  try {
    await work(invoke);
    if (ticket === generation && el("status").textContent === message) status();
  } catch (e) {
    if (ticket === generation) status(e?.message || String(e), true);
  } finally {
    if (ticket === generation) { busy = false; controls(); }
  }
}
function params() {
  const value = name => scan.elements[name].value;
  return {start:value("start"),stop:value("stop"),startEncoding:value("encoding"),stopEncoding:value("encoding"),
    family:value("family"),limit:Number(value("limit")),filters,match};
}
function stateKey() { return "formats:" + JSON.stringify([id,table]); }
function reset() {
  schema = layout = selected = sort = pageQuery = null;
  rows = []; cursors = []; next = ""; filters = []; match = "all";
  drafts.clear(); el("table-state").textContent = ""; controls();
}
async function openTable(invoke, name) {
  reset(); table = name; el("table").value = name; scan.reset();
  if (!name) return;
  schema = await invoke("table/describe",{table});
  const k = stateKey();
  if (!layouts.has(k)) layouts.set(k,{columns:new Map(),hidden:new Set(),widths:new Map(),formats:{}});
  layout = layouts.get(k);
  if (api.capabilities?.storage) {
    const current = layout;
    const saved = await api.storage.get(k).catch(() => null);
    if (current !== layout) return;
    if (saved && typeof saved === "object") layout.formats = saved;
  }
  el("families").replaceChildren();
  el("scan-family").replaceChildren(new Option("全部列族",""));
  for (const family of schema.families) {
    const tr = el("families").insertRow();
    for (const value of [family.name,family.versions,family.ttl === 2147483647 ? "永久" : family.ttl]) tr.insertCell().textContent = value;
    el("scan-family").add(new Option(family.name,family.name));
  }
  el("table-state").textContent = (schema.enabled ? "已启用" : "已停用") + (writable ? " · 可写" : " · 只读");
  draw();
  if (schema.enabled) await page(invoke,params(),[""]);
}
async function refresh(invoke, preferred = table) {
  const result = await invoke("hbase/tables");
  writable = result.writable;
  el("table").replaceChildren(new Option("请选择表",""), ...result.tables.map(n => new Option(n,n)));
  await openTable(invoke,result.tables.includes(preferred) ? preferred : result.tables[0] || "");
  if (!result.tables.length) status("当前没有可见的表。");
}
function from64(s) { return Uint8Array.from(atob(s || ""), c => c.charCodeAt(0)); }
function fromHex(s) {
  if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error("请输入成对的十六进制字符。");
  return Uint8Array.from(s.match(/../g) || [], c => parseInt(c,16));
}
function hex(b) { return Array.from(b,n => n.toString(16).padStart(2,"0")).join(""); }
function literal(s, encoding) { return encoding === "hex" ? fromHex(s) : utf.encode(s); }
function decoded(b) { try { return text.decode(b); } catch { return "0x" + hex(b); } }
function formatted(b, type) {
  const v = new DataView(b.buffer,b.byteOffset,b.byteLength);
  switch (type) {
    case "hex": return "0x" + hex(b);
    case "short": if (b.length === 2) return v.getInt16(0); break;
    case "int": if (b.length === 4) return v.getInt32(0); break;
    case "long": if (b.length === 8) return v.getBigInt64(0); break;
    case "float": if (b.length === 4) return v.getFloat32(0); break;
    case "double": if (b.length === 8) return v.getFloat64(0); break;
    case "boolean": if (b.length === 1) return String(b[0] !== 0); break;
    case "date":
      if (b.length === 8) { const d = new Date(Number(v.getBigInt64(0))); if (!Number.isNaN(+d)) return d.toISOString(); }
      break;
  }
  return decoded(b);
}
function register(cell) {
  const cid = JSON.stringify([cell.family,cell.qualifierHex]);
  if (!layout.columns.has(cid)) layout.columns.set(cid,{id:cid,family:cell.family,qualifier:cell.qualifier,qualifierHex:cell.qualifierHex});
  return layout.columns.get(cid);
}
function label(column) {
  if (!column.family) return column.label;
  return (pageQuery?.family ? "" : column.family + ":") + (column.qualifier || "（空列名）");
}
function columns() {
  if (!layout) return [];
  const family = pageQuery?.family || "";
  return [key,...[...layout.columns.values()].filter(c => !family || c.family === family)];
}
function visible() {
  const all = columns(), shown = all.filter(c => !layout.hidden.has(c.id));
  if (shown.length || !all.length) return shown;
  layout.hidden.delete(key.id); return [key];
}
function value(row,column) {
  if (!column.family) return row.key;
  const change = drafts.get(row.keyHex)?.changes.get(column.id), cell = row.cells.get(column.id);
  return change || cell ? formatted(change ? fromHex(change.value) : from64(cell.data),el("apply-formats").checked ? layout.formats[column.id] : "text") : null;
}
function overflow(row,column) {
  const cell = row.cells.get(column.id);
  return cell && !drafts.get(row.keyHex)?.changes.has(column.id) && from64(cell.data).length < cell.bytes;
}
function gridRows() {
  const current = [...rows];
  for (const [keyHex,draft] of drafts) if (draft.added && !current.some(r => r.keyHex === keyHex)) current.push({keyHex,key:draft.key,cells:new Map()});
  if (!sort) return current;
  return current.sort((a,b) => {
    if (!sort.column.family) return (a.keyHex < b.keyHex ? -1 : a.keyHex > b.keyHex ? 1 : 0) * sort.direction;
    const av = value(a,sort.column), bv = value(b,sort.column);
    if (av === null || bv === null) return av === bv ? 0 : av === null ? 1 : -1;
    const result = typeof av === typeof bv && ["number","bigint"].includes(typeof av) ?
      (av < bv ? -1 : av > bv ? 1 : 0) : String(av).localeCompare(String(bv),"zh-CN",{numeric:true});
    return result * sort.direction;
  });
}
function mark() {
  for (const tr of el("rows").rows) {
    const active = tr.dataset.key === selected?.row.keyHex;
    tr.setAttribute("aria-selected",String(active));
    for (const td of tr.cells) td.classList.toggle("active",active && td.dataset.column === selected.column.id);
  }
}
function gridWidth() {
  el("grid").style.width = [...el("widths").children].reduce((n,c) => n + parseInt(c.style.width,10),0) + "px";
}
function heading(column, col) {
  const title = label(column), th = make("th"), box = make("div","","heading"), caption = make("span",title,"ellipsis");
  caption.title = title;
  const direction = sort?.column.id === column.id ? sort.direction : 0;
  const button = make("button",direction === 1 ? "↑" : direction === -1 ? "↓" : "↕","sort");
  button.type = "button"; button.title = "排序 · " + title;
  th.setAttribute("aria-sort",direction === 1 ? "ascending" : direction === -1 ? "descending" : "none");
  button.onclick = () => { sort = {column,direction: direction === 1 ? -1 : 1}; draw(); };
  const grip = make("span","","resize");
  grip.tabIndex = 0; grip.setAttribute("role","separator"); grip.setAttribute("aria-orientation","vertical");
  grip.setAttribute("aria-label","调整 " + title + " 列宽");
  const width = () => parseInt(col.style.width,10);
  const resize = size => { size = Math.max(68,Math.min(1200,size)); layout.widths.set(column.id,size); col.style.width = size + "px"; gridWidth(); };
  grip.onpointerdown = event => {
    grip.setPointerCapture(event.pointerId);
    const start = event.clientX, initial = width();
    grip.onpointermove = move => resize(initial + move.clientX - start);
    grip.onlostpointercapture = () => { grip.onpointermove = null; };
  };
  grip.onkeydown = event => {
    if (!["ArrowLeft","ArrowRight"].includes(event.key)) return;
    event.preventDefault(); resize(width() + (event.key === "ArrowRight" ? 12 : -12));
  };
  box.append(caption,button); th.append(box,grip); return th;
}
function draw() {
  if (!layout) return;
  const shown = visible(), colgroup = el("widths"), headers = el("headers"), body = el("rows");
  colgroup.replaceChildren(); headers.replaceChildren(); body.replaceChildren();
  for (const column of shown) {
    const col = make("col"); col.style.width = (layout.widths.get(column.id) || (column.family ? 145 : 195)) + "px";
    colgroup.append(col); headers.append(heading(column,col));
  }
  gridWidth();
  for (const row of gridRows()) {
    const tr = body.insertRow(); tr.dataset.key = row.keyHex;
    for (const column of shown) {
      const td = tr.insertCell(); td.dataset.column = column.id;
      const full = String(value(row,column) ?? "") + (overflow(row,column) ? "…" : "");
      const span = make("span",full,"ellipsis"); span.title = full; td.append(span);
      if (drafts.get(row.keyHex)?.changes.has(column.id)) td.classList.add("pending");
      td.onclick = () => { selected = {row,column}; mark(); controls(); };
      td.ondblclick = () => {
        if (busy) return;
        if (column.family && writable && schema.enabled) edit();
        else detail();
      };
    }
  }
  mark();
  el("scan-state").textContent = (rows.length ? "第 " + cursors.length + " 页 · " + rows.length + " 行" :
    next ? "本段无匹配行，可继续翻页。" : "当前范围内没有数据。") +
    (drafts.size ? " · " + drafts.size + " 行待保存" : "") +
    (rows.some(r => r.clipped) ? " · 单行超出响应预算，可按列族缩小范围。" : "");
  controls();
}
async function page(invoke, query, history) {
  const result = await invoke("table/scan",{ ...query,table,after:history.at(-1) });
  rows = result.rows.map(r => ({...r,cells:new Map(r.cells.map(c => [register(c).id,c]))}));
  pageQuery = query; cursors = history; next = result.next || ""; selected = null; draw();
}

function modal(title,note,button,handler) {
  el("dialog-title").textContent = title; el("dialog-note").textContent = note;
  el("dialog-error").textContent = ""; fields.replaceChildren();
  el("submit").hidden = !button; el("submit").textContent = button || "";
  el("cancel").textContent = button ? "取消" : "关闭";
  submit = handler;
  if (!dialog.open) dialog.showModal();
}
function field(name,title,options = {},parent = fields) {
  const label = make("label",title), input = make(options.choices ? "select" : options.multiline ? "textarea" : "input");
  input.name = name; input.required = options.required ?? true;
  for (const [value,name] of options.choices || []) input.add(new Option(name,value));
  if (options.value !== undefined) input.value = options.value;
  label.append(input); parent.append(label); return input;
}
function confirmAction(title,note,work,expected) {
  modal(title,note,title,v => {
    if (expected && v.confirmation !== expected) throw new Error("请输入完整表名。");
    dialog.close(); work();
  });
  if (expected) field("confirmation","输入 " + expected);
}
function discard(work) {
  if (!drafts.size) { work(); return; }
  confirmAction("放弃未保存修改","此操作会丢弃所有待保存的修改。",() => { drafts.clear(); work(); });
}
function mutation(method,title,extra,tableChange = false) {
  action("正在" + title + "…",async invoke => {
    await invoke(method,{table,...extra});
    try {
      if (tableChange) await refresh(invoke,method === "table/drop" ? "" : extra.table || table);
      else if (pageQuery) await page(invoke,pageQuery,[...cursors]);
    } catch {
      status(title + "已完成，刷新失败。请重新刷新。",true); return;
    }
    status(title + "成功。");
  });
}
function familyChoices() { return schema.families.map(f => [f.name,f.name]); }
function familyField(parent = fields) {
  return field("family","列族",{choices:familyChoices(),value:pageQuery?.family || schema.families[0]?.name},parent);
}
function qualifierField(parent = fields) {
  return field("qualifier","列名",{required:false},parent);
}
function stage(rowkey,column,bytes,added = false) {
  if (bytes.length > 65536) throw new Error("单元格编辑最多支持 64 KiB。");
  const draft = drafts.get(rowkey) || {added,key:decoded(fromHex(rowkey)),changes:new Map()};
  if (!draft.changes.has(column.id) && draft.changes.size >= 256) throw new Error("单行最多暂存 256 项修改，请先保存。");
  draft.changes.set(column.id,{family:column.family,qualifier:column.qualifierHex,qualifierEncoding:"hex",value:hex(bytes),valueEncoding:"hex"});
  drafts.set(rowkey,draft);
}
function addRow() {
  modal("添加行","填写第一个单元格，暂存后点击工具栏「保存」。","暂存",v => {
    const rowkey = literal(v.key,v.keyEncoding);
    if (!rowkey.length || rowkey.length > 32767) throw new Error("行键长度必须为 1～32767 字节。");
    const qualifier = literal(v.qualifier,v.qualifierEncoding), keyHex = hex(rowkey);
    const column = register({family:v.family,qualifier:decoded(qualifier),qualifierHex:hex(qualifier)});
    stage(keyHex,column,literal(v.value,v.valueEncoding),!rows.some(row => row.keyHex === keyHex));
    dialog.close(); draw();
  });
  field("key","行键"); field("keyEncoding","行键编码",{choices:encodings});
  familyField(); qualifierField(); field("qualifierEncoding","列名编码",{choices:encodings});
  field("value","值",{required:false,multiline:true}); field("valueEncoding","值编码",{choices:encodings});
}
function addColumn() {
  modal("添加列","编辑新列中的单元格并保存后，HBase 才会存储该列。","添加",v => {
    const qualifier = literal(v.qualifier,v.qualifierEncoding);
    const column = register({family:v.family,qualifier:decoded(qualifier),qualifierHex:hex(qualifier)});
    layout.hidden.delete(column.id); dialog.close(); draw();
    if (pageQuery?.family && pageQuery.family !== v.family) status("已添加列，切换到对应列族或全部列族即可看到。");
  });
  familyField(); qualifierField(); field("qualifierEncoding","列名编码",{choices:encodings});
}
function edit() {
  if (!selected?.column.family || !writable || !schema.enabled) return;
  const {row,column} = selected, cell = row.cells.get(column.id);
  const pending = drafts.get(row.keyHex)?.changes.get(column.id), large = overflow(row,column);
  const bytes = pending ? fromHex(pending.value) : from64(cell?.data);
  let type = "text", initial = "";
  if (!large) {
    try { initial = text.decode(bytes); } catch { type = "hex"; initial = hex(bytes); }
  }
  modal("编辑单元格",row.key + " · " + label(column) + (large ? " · 输入的新值将替换完整原值。" : ""),"暂存",v => {
    stage(row.keyHex,column,literal(v.value,v.encoding)); dialog.close(); draw();
  });
  field("value","值",{multiline:true,required:Boolean(large),value:initial});
  field("encoding","值编码",{choices:encodings,value:type});
}
function remove() {
  const {row,column} = selected;
  if (drafts.has(row.keyHex)) { status("请先保存或撤销当前行的修改。",true); return; }
  const v = {key:row.keyHex,keyEncoding:"hex",confirmed:true};
  if (column.family) {
    if (!row.cells.has(column.id)) { status("该单元格没有值。"); return; }
    confirmAction("删除单元格","将删除 " + row.key + " 中 " + label(column) + " 的所有版本。",() =>
      mutation("cell/delete","删除单元格",{...v,family:column.family,qualifier:column.qualifierHex,qualifierEncoding:"hex"}));
  } else confirmAction("删除整行","将删除行键 " + row.key + " 的所有列与版本。",() => mutation("row/delete","删除整行",v));
}
function save() {
  action("正在保存…",async invoke => {
    let count = 0;
    for (const [key,draft] of drafts) {
      try { await invoke("row/save",{table,key,keyEncoding:"hex",changes:[...draft.changes.values()]}); }
      catch (e) { draw(); throw new Error("已保存 " + count + " 行，其余修改仍待保存。" + (e?.message || String(e))); }
      drafts.delete(key); count++;
    }
    if (pageQuery) {
      try { await page(invoke,pageQuery,[...cursors]); }
      catch { draw(); status("已保存 " + count + " 行，刷新失败。请重新扫描。",true); return; }
    }
    status("已保存 " + count + " 行。");
  });
}
function showColumns() {
  const shown = new Set(visible().map(c => c.id));
  modal("展示列","至少保留一列。","应用",() => {
    const checked = new Set([...fields.querySelectorAll("input:checked")].map(n => n.value));
    if (!checked.size) throw new Error("请至少选择一列。");
    for (const c of columns()) {
      if (checked.has(c.id)) layout.hidden.delete(c.id); else layout.hidden.add(c.id);
    }
    if (!checked.has(selected?.column.id)) selected = null;
    dialog.close(); draw();
  });
  for (const c of columns()) {
    const labelNode = make("label","","check"), input = make("input");
    input.type = "checkbox"; input.value = c.id; input.checked = shown.has(c.id);
    labelNode.append(input,document.createTextNode(label(c))); fields.append(labelNode);
  }
}
function formats() {
  const list = columns().filter(c => c.family);
  if (!list.length) { status("扫描或添加列后即可设置显示格式。"); return; }
  modal("显示格式","数值按 HBase 二进制格式解码，日期按毫秒时间戳显示。","应用",v => {
    for (const c of list) layout.formats[c.id] = v[c.id];
    if (api.capabilities?.storage) api.storage.set(stateKey(),layout.formats)
      .catch(() => status("当前显示格式已应用，写入 DBX 设置失败。",true));
    el("apply-formats").checked = true; dialog.close(); draw();
  });
  for (const c of list) field(c.id,label(c),{choices:types,value:layout.formats[c.id] || "text"});
}
function filter() {
  const draft = filters.slice();
  modal("筛选条件","数值按 HBase 二进制编码比较，日期请输入毫秒时间戳。","应用",() => {
    filters = draft; match = mode.value; dialog.close();
    action("正在筛选…",invoke => page(invoke,params(),[""]));
  });
  const mode = field("match","匹配方式",{choices:[["all","满足全部条件"],["any","满足任一条件"]],value:match});
  const inputs = make("div","","filter-inputs"); fields.append(inputs);
  const family = familyField(inputs);
  const known = field("known","已发现的列",{choices:[],required:false},inputs);
  const qualifier = qualifierField(inputs);
  const encoding = field("qualifierEncoding","列名编码",{choices:encodings},inputs);
  const type = field("type","数据类型",{choices:types},inputs);
  const operator = field("operator","条件",{choices:ops},inputs);
  const value = field("value","值",{required:false},inputs);
  const add = make("button","添加条件"), list = make("div","","filter-list");
  add.type = "button"; fields.append(add,list);
  const sync = () => known.replaceChildren(new Option("手动输入列名",""),...[...layout.columns.values()]
    .filter(c => c.family === family.value).map(c => new Option(c.qualifier || "（空列名）",c.id)));
  family.onchange = sync; sync();
  known.onchange = () => {
    const c = layout.columns.get(known.value);
    if (c) { qualifier.value = c.qualifierHex; encoding.value = "hex"; }
  };
  function render() {
    list.replaceChildren();
    draft.forEach((c,index) => {
      const line = make("div","","filter-item"), remove = make("button","移除");
      remove.type = "button"; remove.onclick = () => { draft.splice(index,1); render(); };
      line.append(make("span",c.family + ":" + c.label + " · " + ops.find(o => o[0] === c.operator)[1] + " · " + c.value),remove);
      list.append(line);
    });
  }
  add.onclick = () => {
    try {
      if (draft.length >= 20) throw new Error("最多可设置 20 条筛选条件。");
      if (!family.value) throw new Error("请选择列族。");
      const bytes = literal(qualifier.value,encoding.value);
      draft.push({family:family.value,qualifier:hex(bytes),qualifierEncoding:"hex",label:decoded(bytes),
        type:type.value,operator:operator.value,value:value.value});
      el("dialog-error").textContent = ""; render();
    } catch (e) { el("dialog-error").textContent = e.message; }
  };
  render();
}

function detailParams(row,column) {
  const input = {table,key:row.keyHex,keyEncoding:"hex"};
  if (column.family) Object.assign(input,{family:column.family,qualifier:column.qualifierHex,qualifierEncoding:"hex"});
  return input;
}
function detail() {
  if (!selected) return;
  const {row,column} = selected;
  action("正在读取详情…",async invoke => {
    const result = await invoke("row/detail",detailParams(row,column));
    modal("详情",row.key + (column.family ? " · " + label(column) : ""),null,null);
    const format = field("format","显示格式",{choices:types,value:layout.formats[column.id] || "text"});
    const body = make("div"); fields.append(body);
    function render() {
      body.replaceChildren();
      const changes = drafts.get(row.keyHex)?.changes || new Map();
      for (const [cid,c] of changes) {
        if (column.family && cid !== column.id) continue;
        body.append(make("p",label(layout.columns.get(cid)) + " · 待保存"),
          make("pre",String(formatted(fromHex(c.value),format.value)),"detail-value"));
      }
      if (!result.cells.length && !body.children.length) body.append(make("p","没有值。"));
      for (const cell of result.cells) {
        const bytes = from64(cell.data), time = new Date(cell.timestamp);
        body.append(make("p",cell.family + ":" + cell.qualifier + " · " + time.toLocaleString("zh-CN") + " · " +
          cell.bytes + " 字节" + (bytes.length < cell.bytes ? " · 已截断预览" : "")),
          make("pre",String(formatted(bytes,format.value)),"detail-value"));
      }
      if (result.clipped) body.append(make("p","响应已截断，选中单元格后可单独查看。"));
    }
    format.onchange = render; render();
  });
}
function copy() {
  const {row,column} = selected;
  action("正在复制…",async invoke => {
    let output, preview = false;
    const pending = drafts.get(row.keyHex)?.changes.has(column.id);
    if (column.family && !pending) {
      const cell = (await invoke("row/detail",detailParams(row,column))).cells[0];
      if (cell && from64(cell.data).length < cell.bytes) throw new Error("该值超过可复制的 64 KiB 上限。");
      output = cell ? String(formatted(from64(cell.data),el("apply-formats").checked ? layout.formats[column.id] : "text")) : "";
    } else if (column.family) {
      output = String(value(row,column) ?? "");
    } else {
      const visibleColumns = visible();
      preview = visibleColumns.some(c => overflow(row,c));
      output = visibleColumns.map(c => {
        const s = String(value(row,c) ?? "") + (overflow(row,c) ? "…" : "");
        return /[\t\r\n"]/.test(s) ? '"' + s.replaceAll('"','""') + '"' : s;
      }).join("\t");
    }
    if (api.clipboard?.writeText) await api.clipboard.writeText(output);
    else if (api.copy) await api.copy(output);
    else throw new Error("当前 DBX 宿主未提供剪贴板接口。");
    status(preview ? "已复制本行可见列的预览。" : "已复制。");
  });
}
el("dialog-form").onsubmit = event => {
  event.preventDefault();
  try { submit?.(Object.fromEntries(new FormData(el("dialog-form")))); }
  catch (e) { el("dialog-error").textContent = e.message; }
};
el("cancel").onclick = () => dialog.close();
el("table").onchange = event => {
  const chosen = event.target.value; event.target.value = table;
  discard(() => action("正在切换表…",invoke => openTable(invoke,chosen)));
};
el("refresh").onclick = () => discard(() => action("正在刷新…",refresh));
el("create").onclick = () => discard(() => {
  modal("新建表","","新建表",v => {
    const families = v.families.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    if (!v.table.trim() || !families.length) throw new Error("请填写表名和至少一个列族。");
    dialog.close(); mutation("table/create","新建表",{table:v.table.trim(),families},true);
  });
  field("table","表名"); field("families","列族（逗号分隔）");
});
el("add-family").onclick = () => discard(() => {
  modal("添加列族","","添加列族",v => {
    if (!v.family.trim()) throw new Error("请填写列族名。");
    dialog.close(); mutation("table/addFamily","添加列族",{family:v.family.trim()},true);
  });
  field("family","列族");
});
for (const [name,label,note] of [["truncate","清空表数据","将删除全表数据并保留表结构。"],["drop","删除表","将删除表结构和全部数据。"]]) {
  el(name).onclick = () => discard(() => confirmAction(label,note,() => mutation("table/" + name,label,{confirmation:table},true),table));
}
for (const [name,handler] of Object.entries({filter, detail, "add-row":addRow, "add-column":addColumn,
  "edit-cell":edit, save, delete:remove, copy, columns:showColumns, formats})) el(name).onclick = handler;
el("discard").onclick = () => discard(draw);
el("hide").onclick = () => {
  if (visible().length < 2 || !selected) return;
  layout.hidden.add(selected.column.id); selected = null; draw();
};
el("apply-formats").onchange = draw;
scan.onsubmit = event => {
  event.preventDefault(); action("正在扫描…",invoke => page(invoke,params(),[""]));
};
el("scan-family").onchange = () => { if (scan.reportValidity()) scan.requestSubmit(); };
el("previous").onclick = () => action("正在加载上一页…",invoke => page(invoke,pageQuery,cursors.slice(0,-1)));
el("next").onclick = () => action("正在加载下一页…",invoke => page(invoke,pageQuery,[...cursors,next]));
function context(ctx) {
  const nextId = ctx?.connectionId || "";
  if (id && id === nextId) return;
  generation++; id = nextId; busy = writable = false; table = "";
  if (dialog.open) dialog.close();
  el("table").replaceChildren(new Option("请选择表","")); reset();
  if (id) action("正在加载 HBase 表…",refresh);
  else status("请从 DBX 的 HBase 连接打开工作台。");
}
function theme() {
  const appearance = api.theme?.appearance;
  document.documentElement.dataset.theme = appearance === "dark" || appearance === "light" ? appearance :
    (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}
controls();
if (!api) status("请在 DBX 中打开此工作台。",true);
else {
  try { await api.ready; theme(); api.onInit?.(theme); api.onContext?.(context); context(api.context); }
  catch { status("DBX 工作台初始化失败。",true); }
}
