# IoTBench · 工业物联网工程师在线工具箱

纯前端、零后端、可直接免费部署到 **Cloudflare Pages** 的垂直 SEO 工具站 MVP。所有数据与规范均来自公开标准（Modbus / 3GPP / IEEE），不包含任何企业内部资料。

## 已内置 5 大工具
1. **Modbus RTU/TCP 帧构建与 CRC16 校验解析**：支持 0 基 / PLC 40001 自动转换、异常码解释与 `ABCD`/`CDAB`/`BADC`/`DCBA` 四种字节序解码。
2. **Modbus 点位表批量转 JSON / Node-RED Flow**：直接粘贴 Excel/TSV/CSV，自动检测 32 位寄存器重叠冲突，一键导出可导入的 Node-RED Flow。
3. **4G/5G 频段与天线选型速查 + FSPL 路径损耗计算**：覆盖国内四大运营商与欧美常见频段。
4. **公共 / 物联网 APN 速查表**：支持关键词检索与一键复制。
5. **RS485 波特率帧时长（T1.5 / T3.5）与直流供电铜线压降估算**。

## 部署到 Cloudflare Pages（免费）
方式 A（推荐，命令行）：
```bash
npx wrangler pages deploy . --project-name=iotbench
```
方式 B（网页拖拽）：登录 Cloudflare Dashboard → Workers & Pages → Create → Pages → Upload assets → 直接上传本目录即可。

上线后记得把 `robots.txt` 与 `sitemap.xml` 里的 `iotbench.example.com` 替换成你自己的域名。

## 后续变现接入
- 稳定有自然搜索流量后，可申请 Google AdSense 或百度联盟，放入页脚预留位；
- 可在「点位表转 Node-RED」页下方挂你自己的付费/开源工具链接（例如 WorkBuddy 工业物联网相关 Skill 或闲鱼定制服务）。
