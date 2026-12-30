/* IoTBench - Pure client-side industrial IoT utilities */
(function (root) {
  "use strict";

  // ====== Core pure functions (also exported for Node.js tests) ======
  function calcModbusCRC16(bytes) {
    let crc = 0xffff;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i] & 0xff;
      for (let j = 0; j < 8; j++) {
        if (crc & 0x0001) {
          crc = (crc >>> 1) ^ 0xa001;
        } else {
          crc = crc >>> 1;
        }
      }
    }
    return crc & 0xffff;
  }

  function parseHexString(input) {
    if (!input || !input.trim()) return [];
    const cleaned = input
      .replace(/0x/gi, "")
      .replace(/[,;:\-\s]+/g, "")
      .toUpperCase();
    if (!/^[0-9A-F]+$/.test(cleaned)) {
      throw new Error("包含非法十六进制字符（仅支持 0-9, A-F, 空格, 逗号, 0x）");
    }
    if (cleaned.length % 2 !== 0) {
      throw new Error("十六进制字符数为奇数，请补齐前导 0");
    }
    const out = [];
    for (let i = 0; i < cleaned.length; i += 2) {
      out.push(parseInt(cleaned.slice(i, i + 2), 16));
    }
    return out;
  }

  function toHex(bytes, sep = " ") {
    return Array.from(bytes, (b) => (b & 0xff).toString(16).toUpperCase().padStart(2, "0")).join(sep);
  }

  function buildModbusRequest({ slave, func, addr, qty, addrMode = "0", txId = 1 }) {
    let regAddr = Number(addr);
    if (addrMode === "40001" && regAddr >= 40001) regAddr -= 40001;
    else if (addrMode === "40001" && regAddr >= 30001 && regAddr < 40000) regAddr -= 30001;
    else if (addrMode === "40001" && regAddr >= 10001 && regAddr < 20000) regAddr -= 10001;
    else if (addrMode === "40001" && regAddr >= 1 && regAddr < 10000) regAddr -= 1;
    regAddr = Math.max(0, Math.min(0xffff, regAddr));
    const q = func === 5 ? (qty ? 0xff00 : 0x0000) : Math.max(0, Math.min(0xffff, Number(qty)));
    const pdu = [func & 0xff, (regAddr >> 8) & 0xff, regAddr & 0xff, (q >> 8) & 0xff, q & 0xff];
    const rtuNoCrc = [slave & 0xff, ...pdu];
    const crc = calcModbusCRC16(rtuNoCrc);
    const rtu = [...rtuNoCrc, crc & 0xff, (crc >> 8) & 0xff];
    const len = pdu.length + 1;
    const tcp = [(txId >> 8) & 0xff, txId & 0xff, 0x00, 0x00, (len >> 8) & 0xff, len & 0xff, slave & 0xff, ...pdu];
    return { rtu, tcp, crc, regAddr };
  }

  function reorder4(b, order) {
    // b = [A, B, C, D]
    const [A, B, C, D] = b;
    if (order === "ABCD") return [A, B, C, D];
    if (order === "CDAB") return [C, D, A, B];
    if (order === "BADC") return [B, A, D, C];
    if (order === "DCBA") return [D, C, B, A];
    return [A, B, C, D];
  }

  function decode4Bytes(fourBytes, order) {
    const ordered = reorder4(fourBytes, order);
    const buf = new ArrayBuffer(4);
    const u8 = new Uint8Array(buf);
    for (let i = 0; i < 4; i++) u8[i] = ordered[i] & 0xff;
    const dv = new DataView(buf);
    return {
      int32: dv.getInt32(0, false),
      uint32: dv.getUint32(0, false),
      float32: dv.getFloat32(0, false),
    };
  }

  function calcModbusTiming(baud, bitsPerChar, frameBytes) {
    const charUs = (bitsPerChar / baud) * 1e6;
    const t15Us = baud > 19200 ? 750 : charUs * 1.5;
    const t35Us = baud > 19200 ? 1750 : charUs * 3.5;
    const frameMs = (charUs * frameBytes) / 1000;
    return {
      charMs: charUs / 1000,
      t15Ms: t15Us / 1000,
      t35Ms: t35Us / 1000,
      frameMs,
      clamped: baud > 19200,
    };
  }

  function calcFspl(freqMhz, distKm, txDbm, gainDbi) {
    const fspl = 32.44 + 20 * Math.log10(freqMhz) + 20 * Math.log10(distKm);
    const rxDbm = txDbm + gainDbi - fspl;
    return { fspl, rxDbm };
  }

  function calcDcDrop(volt, current, oneWayMeters, areaMm2) {
    const rho = 0.0175; // copper Ω·mm²/m at 20°C
    const rLoop = (rho * (2 * oneWayMeters)) / areaMm2;
    const vDrop = current * rLoop;
    const vEnd = volt - vDrop;
    const pct = (vDrop / volt) * 100;
    const pLoss = current * current * rLoop;
    return { rLoop, vDrop, vEnd, pct, pLoss };
  }

  function parseRegisterCsv(text, normalize = "auto") {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const points = [];
    const warnings = [];
    const occupied = new Map();

    const widthMap = {
      bool: 1,
      uint16: 1,
      int16: 1,
      uint32: 2,
      int32: 2,
      float32: 2,
    };

    lines.forEach((line, idx) => {
      const cols = line.split(/[\t,]/).map((c) => c.trim());
      if (cols.length < 2) {
        warnings.push(`第 ${idx + 1} 行列数不足，已跳过：${line}`);
        return;
      }
      if (idx === 0 && /名称|name|地址|addr/i.test(cols[0] + cols[1])) return;

      const name = cols[0];
      const rawAddr = Number(cols[1]);
      if (!Number.isFinite(rawAddr) || rawAddr < 0) {
        warnings.push(`第 ${idx + 1} 行地址无效（${cols[1]}），已跳过`);
        return;
      }
      const type = (cols[2] || "uint16").toLowerCase();
      if (!(type in widthMap)) {
        warnings.push(`第 ${idx + 1} 行类型「${cols[2]}」未识别，按 uint16 处理`);
      }
      const effType = type in widthMap ? type : "uint16";
      const scale = cols[3] !== undefined && cols[3] !== "" ? Number(cols[3]) : 1;
      const unit = cols[4] || "";
      let fc = cols[5] ? Number(cols[5]) : effType === "bool" ? 1 : 3;

      let addr = rawAddr;
      if (normalize === "auto") {
        if (rawAddr >= 40001 && rawAddr <= 49999) {
          addr = rawAddr - 40001;
          fc = 3;
        } else if (rawAddr >= 30001 && rawAddr <= 39999) {
          addr = rawAddr - 30001;
          fc = 4;
        } else if (rawAddr >= 10001 && rawAddr <= 19999) {
          addr = rawAddr - 10001;
          fc = 2;
        }
      } else if (normalize === "minus1" && rawAddr >= 1) {
        addr = rawAddr - 1;
      }

      const len = widthMap[effType];
      if (fc === 3 || fc === 4) {
        for (let offset = 0; offset < len; offset++) {
          const key = `${fc}:${addr + offset}`;
          if (occupied.has(key)) {
            warnings.push(`地址冲突：FC${fc} 寄存器 ${addr + offset} 被「${occupied.get(key)}」与「${name}」重复占用`);
          } else {
            occupied.set(key, name);
          }
        }
      }

      points.push({ name, rawAddr, addr, type: effType, length: len, scale: Number.isFinite(scale) ? scale : 1, unit, fc });
    });

    return { points, warnings };
  }

  function buildNodeRedFlow(deviceName, slaveId, endian, points) {
    const tabId = "iotbench_tab_1";
    const fc3Points = points.filter((p) => p.fc === 3);
    const minAddr = fc3Points.length ? Math.min(...fc3Points.map((p) => p.addr)) : 0;
    const maxEnd = fc3Points.length ? Math.max(...fc3Points.map((p) => p.addr + p.length)) : 1;
    const totalQty = Math.max(1, maxEnd - minAddr);

    const funcBodyLines = [
      `// IoTBench 自动生成 - 设备: ${deviceName}, 字节序: ${endian}`,
      `const buf = msg.responseBuffer ? msg.responseBuffer.buffer : msg.payload.buffer;`,
      `if (!buf) { node.error("未找到 Modbus Buffer，请检查上游节点输出"); return null; }`,
      `const base = ${minAddr};`,
      `function read4(byteOffset, order) {`,
      `  const A = buf[byteOffset], B = buf[byteOffset+1], C = buf[byteOffset+2], D = buf[byteOffset+3];`,
      `  const seq = order === "CDAB" ? [C,D,A,B] : order === "BADC" ? [B,A,D,C] : order === "DCBA" ? [D,C,B,A] : [A,B,C,D];`,
      `  return Buffer.from(seq);`,
      `}`,
      `const out = {};`,
    ];
    points.forEach((p) => {
      if (p.fc !== 3) return;
      const byteOff = (p.addr - minAddr) * 2;
      const key = JSON.stringify(p.name);
      if (p.type === "uint16") {
        funcBodyLines.push(`out[${key}] = Number((buf.readUInt16BE(${byteOff}) * ${p.scale}).toFixed(4));`);
      } else if (p.type === "int16") {
        funcBodyLines.push(`out[${key}] = Number((buf.readInt16BE(${byteOff}) * ${p.scale}).toFixed(4));`);
      } else if (p.type === "float32") {
        funcBodyLines.push(`out[${key}] = Number((read4(${byteOff}, "${endian}").readFloatBE(0) * ${p.scale}).toFixed(4));`);
      } else if (p.type === "uint32") {
        funcBodyLines.push(`out[${key}] = Number((read4(${byteOff}, "${endian}").readUInt32BE(0) * ${p.scale}).toFixed(4));`);
      } else if (p.type === "int32") {
        funcBodyLines.push(`out[${key}] = Number((read4(${byteOff}, "${endian}").readInt32BE(0) * ${p.scale}).toFixed(4));`);
      }
    });
    funcBodyLines.push(`msg.payload = { device: ${JSON.stringify(deviceName)}, ts: Date.now(), data: out };`);
    funcBodyLines.push(`return msg;`);

    return [
      { id: tabId, type: "tab", label: `IoTBench_${deviceName}`, disabled: false, info: "由 IoTBench 自动生成的 Modbus 解析流" },
      {
        id: "mb_read_1",
        type: "modbus-read",
        z: tabId,
        name: `读取 ${deviceName} FC03`,
        topic: deviceName,
        dataType: "HoldingRegister",
        adr: String(minAddr),
        quantity: String(totalQty),
        rate: "10",
        rateUnit: "s",
        unitid: String(slaveId),
        x: 200,
        y: 140,
        wires: [["mb_parse_1"], []],
      },
      {
        id: "mb_parse_1",
        type: "function",
        z: tabId,
        name: `解析点位 (${endian})`,
        func: funcBodyLines.join("\n"),
        outputs: 1,
        x: 450,
        y: 140,
        wires: [["dbg_1"]],
      },
      {
        id: "dbg_1",
        type: "debug",
        z: tabId,
        name: "输出 JSON",
        active: true,
        tosidebar: true,
        x: 680,
        y: 140,
        wires: [],
      },
    ];
  }

  // Export for automated Node.js verification
  const api = {
    calcModbusCRC16,
    parseHexString,
    toHex,
    buildModbusRequest,
    decode4Bytes,
    calcModbusTiming,
    calcFspl,
    calcDcDrop,
    parseRegisterCsv,
    buildNodeRedFlow,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
    return;
  }

  // ====== Reference datasets (public 3GPP / carrier standards only) ======
  const BANDS = [
    { gen: "4G", band: "B1 (FDD)", freq: "1920–1980 / 2110–2170", mid: 2040, carrier: "联通 / 电信", pen: "中", ant: "胶棒 / 吸盘 / PCB 通用全向" },
    { gen: "4G", band: "B3 (FDD)", freq: "1710–1785 / 1805–1880", mid: 1800, carrier: "移动 / 联通 / 电信", pen: "中", ant: "胶棒 / 吸盘（室外主力覆盖频段）" },
    { gen: "4G", band: "B5 (FDD)", freq: "824–849 / 869–894", mid: 859, carrier: "电信 / 海外", pen: "强", ant: "低频加强胶棒 / 玻璃钢全向" },
    { gen: "4G", band: "B8 (FDD)", freq: "880–915 / 925–960", mid: 920, carrier: "移动 / 联通 / 海外", pen: "强", ant: "低频吸盘 / 玻璃钢（地下室/地库优选）" },
    { gen: "4G", band: "B38 / B41 (TDD)", freq: "2515–2675", mid: 2595, carrier: "移动 / 广电", pen: "弱", ant: "高频宽带吸盘 / 室外定向八木" },
    { gen: "4G", band: "B39 (TDD)", freq: "1880–1920", mid: 1900, carrier: "移动", pen: "中", ant: "全向胶棒 / 吸盘" },
    { gen: "4G", band: "B40 (TDD)", freq: "2300–2400", mid: 2350, carrier: "移动", pen: "中偏弱", ant: "高频吸盘 / 室内吸顶" },
    { gen: "5G", band: "N28 (FDD)", freq: "703–748 / 758–803", mid: 750, carrier: "移动 / 广电", pen: "极强", ant: "700M 宽频玻璃钢 / 低频拉杆（偏远与地下优选）" },
    { gen: "5G", band: "N1 (FDD)", freq: "1920–1980 / 2110–2170", mid: 2040, carrier: "联通 / 电信", pen: "中", ant: "5G 全频 MIMO 吸盘 / 胶棒" },
    { gen: "5G", band: "N41 (TDD)", freq: "2515–2675", mid: 2595, carrier: "移动", pen: "弱", ant: "5G 4×4 MIMO 吸盘 / 室外板状定向" },
    { gen: "5G", band: "N78 (TDD)", freq: "3300–3600", mid: 3450, carrier: "联通 / 电信", pen: "弱", ant: "3.5G 宽频 MIMO 室外板状/玻璃钢（大带宽首选）" },
    { gen: "5G", band: "N79 (TDD)", freq: "4800–4900", mid: 4850, carrier: "移动 / 广电", pen: "极弱", ant: "高增益室外定向 / 工业专网专用" },
    { gen: "4G", band: "B12 / B13 / B17", freq: "699–787", mid: 740, carrier: "海外（北美）", pen: "极强", ant: "698–960 低频全向" },
    { gen: "4G", band: "B20 (FDD)", freq: "791–862", mid: 825, carrier: "海外（欧洲）", pen: "强", ant: "800M 低频吸盘 / 玻璃钢" },
  ];

  const APNS = [
    { region: "中国", carrier: "中国移动 (公网)", apn: "cmnet", note: "无账号密码；常见 4G/5G 模组默认" },
    { region: "中国", carrier: "中国移动 (物联卡)", apn: "cmiot", note: "无账号密码；通用物联网卡常用" },
    { region: "中国", carrier: "中国移动 (NB-IoT)", apn: "cmnbiot", note: "无账号密码；NB-IoT 模组专用" },
    { region: "中国", carrier: "中国联通 (4G/5G 公网)", apn: "3gnet", note: "无账号密码；兼容 3G/4G/5G" },
    { region: "中国", carrier: "中国联通 (物联卡)", apn: "wonet", note: "无账号密码；联通物联网公网 APN" },
    { region: "中国", carrier: "中国电信 (公网)", apn: "ctnet", note: "无账号密码；电信手机/物联卡通用" },
    { region: "中国", carrier: "中国广电", apn: "cbnet", note: "无账号密码；N28 广电卡常用" },
    { region: "亚太", carrier: "SoftBank / 通用 (JP)", apn: "plus.4g", note: "参考当地开卡说明，部分卡需 CHAP" },
    { region: "亚太", carrier: "Singtel (SG)", apn: "e-ideas", note: "无账号密码；新加坡常见数据 APN" },
    { region: "欧美/全球", carrier: "Hologram IoT", apn: "hologram", note: "无账号密码；全球漫游开发者常用" },
    { region: "欧美/全球", carrier: "Soracom IoT", apn: "soracom.io", note: "用户名 sora / 密码 sora（CHAP）" },
    { region: "欧美/全球", carrier: "T-Mobile US (IoT)", apn: "fast.t-mobile.com", note: "无账号密码；北美常见 LTE" },
    { region: "欧美/全球", carrier: "Vodafone Global IoT", apn: "internet", note: "公网参考；企业 APN 须按合同下发" },
  ];

  const EXCEPTION_CODES = {
    0x01: "非法功能码 (Illegal Function)",
    0x02: "非法数据地址 (Illegal Data Address) — 常见于 40001/0 基混淆或越界",
    0x03: "非法数据值 (Illegal Data Value)",
    0x04: "从站设备故障 (Slave Device Failure)",
    0x05: "确认 (Acknowledge)，耗时处理中",
    0x06: "从站忙 (Slave Device Busy)",
    0x0a: "网关路径不可用",
    0x0b: "网关目标设备无响应",
  };

  // ====== UI helpers ======
  const $ = (id) => document.getElementById(id);
  const toastEl = $("toast");
  let toastTimer = null;

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 1800);
  }

  function copyText(text) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showToast("已复制到剪贴板"));
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      showToast("已复制到剪贴板");
    }
  }

  function downloadFile(filename, content) {
    const blob = new Blob([content], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Theme toggle
  $("themeToggle").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
  });

  // Tab switching
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      $("panel-" + btn.dataset.tab).classList.add("active");
    });
  });

  // Copy buttons
  document.querySelectorAll(".copy-btn").forEach((btn) => {
    btn.addEventListener("click", () => copyText($(btn.dataset.copy).textContent));
  });

  // ====== TOOL 1: Modbus ======
  function updateMbBuilder() {
    const func = Number($("mbFunc").value);
    $("mbQtyLabel").firstChild.textContent =
      func === 5 ? "写入值 (1=ON/FF00, 0=OFF/0000)" : func === 6 ? "写入寄存器值 (0–65535)" : "寄存器 / 线圈数量";
    const res = buildModbusRequest({
      slave: Number($("mbSlave").value),
      func,
      addr: Number($("mbAddr").value),
      qty: Number($("mbQty").value),
      addrMode: $("mbAddrMode").value,
      txId: Number($("mbTxId").value),
    });
    $("mbRtuOut").textContent = toHex(res.rtu);
    $("mbTcpOut").textContent = toHex(res.tcp);
  }

  ["mbSlave", "mbFunc", "mbAddrMode", "mbAddr", "mbQty", "mbTxId"].forEach((id) =>
    $(id).addEventListener("input", updateMbBuilder)
  );
  $("btnBuildMb").addEventListener("click", updateMbBuilder);

  function renderMbParse() {
    const summary = $("mbParseSummary");
    const tbody = $("mbDecodeTable").querySelector("tbody");
    tbody.innerHTML = "";
    try {
      const bytes = parseHexString($("mbHexIn").value);
      if (bytes.length < 2) {
        summary.className = "result-banner muted";
        summary.textContent = "请输入至少 2 个字节的十六进制报文。";
        return;
      }

      const fullCrc = calcModbusCRC16(bytes);
      const bodyCrc = calcModbusCRC16(bytes.slice(0, -2));
      const tailLo = bytes[bytes.length - 2];
      const tailHi = bytes[bytes.length - 1];
      const crcOk = bytes.length >= 4 && (bodyCrc & 0xff) === tailLo && ((bodyCrc >> 8) & 0xff) === tailHi;

      if (crcOk) {
        summary.className = "result-banner ok";
        summary.textContent = `✅ CRC16 校验通过！报文尾字节：${toHex([tailLo, tailHi])}（低字节在前）。`;
      } else {
        summary.className = "result-banner warn";
        summary.textContent = `⚠️ 按整串计算的 Modbus CRC16：低字节在前 = ${toHex([fullCrc & 0xff, (fullCrc >> 8) & 0xff])} | 16位值 = 0x${fullCrc.toString(16).toUpperCase().padStart(4, "0")}`;
      }

      const payload = crcOk ? bytes.slice(0, -2) : bytes;
      const rows = [];
      rows.push(["补全 CRC16 后完整 RTU 帧", toHex([...payload, calcModbusCRC16(payload) & 0xff, (calcModbusCRC16(payload) >> 8) & 0xff]), "可直接复制发给串口调试助手"]);

      if (payload.length >= 3 && (payload[1] & 0x80)) {
        const exc = payload[2];
        rows.push([`异常响应 (FC 0x${payload[1].toString(16).toUpperCase()})`, `0x${exc.toString(16).toUpperCase().padStart(2, "0")}`, EXCEPTION_CODES[exc] || "未知异常码"]);
      }

      // Extract data bytes for FC03/04 response: [slave, fc, byteCount, ...data]
      let dataBytes = [];
      if (payload.length >= 5 && (payload[1] === 3 || payload[1] === 4) && payload[2] === payload.length - 3) {
        dataBytes = payload.slice(3);
      } else if (payload.length >= 2) {
        dataBytes = payload;
      }

      if (dataBytes.length >= 2) {
        const u16 = ((dataBytes[0] << 8) | dataBytes[1]) >>> 0;
        const i16 = u16 > 0x7fff ? u16 - 0x10000 : u16;
        rows.push(["首寄存器 UInt16 / Int16 (BE)", `${u16} / ${i16}`, `HEX: ${toHex(dataBytes.slice(0, 2))}`]);
      }

      if (dataBytes.length >= 4) {
        ["ABCD", "CDAB", "BADC", "DCBA"].forEach((order) => {
          const d = decode4Bytes(dataBytes.slice(0, 4), order);
          rows.push([`4 字节 (${order})`, `Float32=${Number.isFinite(d.float32) ? d.float32.toPrecision(6) : "NaN"} | Int32=${d.int32} | UInt32=${d.uint32}`, `源字节: ${toHex(dataBytes.slice(0, 4))}`]);
        });
      }

      rows.forEach(([k, v, desc]) => {
        const tr = document.createElement("tr");
        tr.innerHTML = `<td class="mono">${k}</td><td class="mono"><strong>${v}</strong></td><td>${desc}</td>`;
        tbody.appendChild(tr);
      });
    } catch (e) {
      summary.className = "result-banner err";
      summary.textContent = "❌ " + e.message;
    }
  }

  $("btnCalcCrc").addEventListener("click", renderMbParse);
  $("mbHexIn").addEventListener("input", renderMbParse);
  $("btnPresetReq").addEventListener("click", () => {
    $("mbHexIn").value = "01 03 00 00 00 02 C4 0B";
    renderMbParse();
  });
  $("btnPresetFloat").addEventListener("click", () => {
    $("mbHexIn").value = "01 03 04 42 28 00 00 6E 43";
    renderMbParse();
  });
  $("btnPresetErr").addEventListener("click", () => {
    $("mbHexIn").value = "01 83 02 C0 F1";
    renderMbParse();
  });

  // ====== TOOL 2: Register Map Converter ======
  function runMapper() {
    const dev = $("mapDevice").value.trim() || "device_1";
    const slave = Number($("mapSlave").value) || 1;
    const endian = $("mapEndian").value;
    const norm = $("mapNormalize").value;
    const { points, warnings } = parseRegisterCsv($("mapInput").value, norm);

    const warnBox = $("mapWarnings");
    warnBox.innerHTML = "";
    warnings.forEach((w) => {
      const div = document.createElement("div");
      div.className = "warn-item";
      div.textContent = "⚠️ " + w;
      warnBox.appendChild(div);
    });

    const jsonCfg = { device: dev, slaveId: slave, byteOrder: endian, pointCount: points.length, points };
    $("mapJsonOut").textContent = JSON.stringify(jsonCfg, null, 2);
    $("mapNrOut").textContent = JSON.stringify(buildNodeRedFlow(dev, slave, endian, points), null, 2);
  }

  $("btnConvertMap").addEventListener("click", runMapper);
  $("btnLoadSampleCsv").addEventListener("click", () => {
    $("mapInput").value =
      "名称,地址,类型,缩放系数,单位,功能码\nA相电压,40001,uint16,0.1,V,3\nB相电压,40002,uint16,0.1,V,3\nC相电压,40003,uint16,0.1,V,3\n有功总功率,40004,float32,1,kW,3\n正向总电能,40006,uint32,0.01,kWh,3\n设备告警,0,bool,1,,1";
    runMapper();
  });
  $("btnDlJson").addEventListener("click", () => downloadFile(`${$("mapDevice").value || "modbus"}_points.json`, $("mapJsonOut").textContent));
  $("btnDlNr").addEventListener("click", () => downloadFile(`${$("mapDevice").value || "modbus"}_nodered_flow.json`, $("mapNrOut").textContent));

  // ====== TOOL 3: Bands & FSPL ======
  function renderBands() {
    const gen = $("bandGen").value;
    const car = $("bandCarrier").value;
    const q = $("bandSearch").value.trim().toLowerCase();
    const tbody = $("bandTable").querySelector("tbody");
    tbody.innerHTML = "";
    BANDS.filter((b) => {
      if (gen !== "all" && b.gen !== gen) return false;
      if (car !== "all" && !b.carrier.includes(car)) return false;
      if (q && !(b.band + b.freq + b.carrier + b.ant).toLowerCase().includes(q)) return false;
      return true;
    }).forEach((b) => {
      const lamCm = (30000 / b.mid).toFixed(1);
      const qtrCm = (30000 / b.mid / 4).toFixed(1);
      const tr = document.createElement("tr");
      const penCls = b.pen.includes("强") ? "ok" : b.pen.includes("弱") ? "warn" : "";
      tr.innerHTML = `
        <td><span class="tag">${b.gen}</span> <strong>${b.band}</strong></td>
        <td class="mono">${b.freq}</td>
        <td class="mono">${lamCm} cm (λ/4≈${qtrCm})</td>
        <td>${b.carrier}</td>
        <td><span class="tag ${penCls}">${b.pen}</span></td>
        <td>${b.ant}</td>`;
      tbody.appendChild(tr);
    });
  }
  ["bandGen", "bandCarrier", "bandSearch"].forEach((id) => $(id).addEventListener("input", renderBands));

  function renderFspl() {
    const f = Math.max(1, Number($("fsplFreq").value) || 900);
    const d = Math.max(0.001, Number($("fsplDist").value) || 1);
    const tx = Number($("fsplTx").value) || 0;
    const g = Number($("fsplGain").value) || 0;
    const { fspl, rxDbm } = calcFspl(f, d, tx, g);
    $("fsplOut").className = "result-banner " + (rxDbm >= -95 ? "ok" : rxDbm >= -110 ? "warn" : "err");
    $("fsplOut").textContent = `自由空间路径损耗 FSPL = ${fspl.toFixed(2)} dB ｜ 理想接收电平 ≈ ${rxDbm.toFixed(2)} dBm（扣除墙体/电柜损耗前）`;
  }
  ["fsplFreq", "fsplDist", "fsplTx", "fsplGain"].forEach((id) => $(id).addEventListener("input", renderFspl));

  // ====== TOOL 4: APN ======
  function renderApn() {
    const q = $("apnSearch").value.trim().toLowerCase();
    const reg = $("apnRegion").value;
    const tbody = $("apnTable").querySelector("tbody");
    tbody.innerHTML = "";
    APNS.filter((a) => {
      if (reg !== "all" && a.region !== reg) return false;
      if (q && !(a.region + a.carrier + a.apn + a.note).toLowerCase().includes(q)) return false;
      return true;
    }).forEach((a) => {
      const tr = document.createElement("tr");
      const btn = document.createElement("button");
      btn.className = "btn btn-ghost btn-sm";
      btn.type = "button";
      btn.textContent = "复制 APN";
      btn.addEventListener("click", () => copyText(a.apn));
      tr.innerHTML = `<td>${a.region}</td><td>${a.carrier}</td><td class="mono"><strong>${a.apn}</strong></td><td>${a.note}</td><td></td>`;
      tr.lastElementChild.appendChild(btn);
      tbody.appendChild(tr);
    });
  }
  ["apnSearch", "apnRegion"].forEach((id) => $(id).addEventListener("input", renderApn));

  // ====== TOOL 5: RS485 & DC Drop ======
  function renderRs485() {
    const baud = Number($("rsBaud").value);
    const bits = Number($("rsBits").value);
    const bytes = Math.max(1, Number($("rsBytes").value) || 1);
    const loadFactor = Number($("rsLoad").value);
    const t = calcModbusTiming(baud, bits, bytes);
    const maxDevs = 32 * loadFactor;
    $("rsOut").className = "result-banner ok";
    $("rsOut").textContent = `单帧耗时 = ${t.frameMs.toFixed(2)} ms ｜ T1.5 = ${t.t15Ms.toFixed(2)} ms ｜ T3.5 = ${t.t35Ms.toFixed(2)} ms${t.clamped ? "（已按规范钳位）" : ""} ｜ 总线最多挂载约 ${maxDevs} 台`;
  }
  ["rsBaud", "rsBits", "rsBytes", "rsLoad"].forEach((id) => $(id).addEventListener("input", renderRs485));

  function renderDc() {
    const v = Number($("dcVolt").value);
    const c = Math.max(0.01, Number($("dcCurr").value) || 0.1);
    const l = Math.max(0.1, Number($("dcLen").value) || 1);
    const a = Number($("dcArea").value);
    const r = calcDcDrop(v, c, l, a);
    const status = r.pct <= 5 ? "ok" : r.pct <= 10 ? "warn" : "err";
    const tip = r.pct <= 5 ? "推荐（压降 ≤ 5%）" : r.pct <= 10 ? "勉强可用（建议加粗线径）" : "风险高（易导致网关/模组掉电重启）";
    $("dcOut").className = "result-banner " + status;
    $("dcOut").textContent = `末端电压 = ${r.vEnd.toFixed(2)} V ｜ 压降 = ${r.vDrop.toFixed(2)} V (${r.pct.toFixed(1)}%) ｜ 环路电阻 = ${r.rLoop.toFixed(2)} Ω ｜ 线损 = ${r.pLoss.toFixed(2)} W · ${tip}`;
  }
  ["dcVolt", "dcCurr", "dcLen", "dcArea"].forEach((id) => $(id).addEventListener("input", renderDc));

  // Initial render
  updateMbBuilder();
  renderMbParse();
  runMapper();
  renderBands();
  renderFspl();
  renderApn();
  renderRs485();
  renderDc();
})(typeof window !== "undefined" ? window : globalThis);
