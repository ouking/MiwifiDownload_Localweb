# 免责声明（Disclaimer）

**English version below. 中文在上，以中文为准。**

---

## 中文版

### 1. 非官方项目

本项目（MiwifiDownload_Localweb / localMiwifi）是一个**个人开发的第三方工具**，
与小米科技（Xiaomi Communications Co., Ltd.）没有任何隶属、授权、合作或背书关系。

本项目使用的所有接口均为**小米路由器固件中的本地私有接口**，属于未公开文档的
内部实现。小米公司不保证这些接口的稳定性，固件升级后可能随时变更、失效或行为改变。

「小米」「MiWiFi」「小米路由器」及相关名称、标识、界面元素均为**小米公司的商标**，
此处仅用于**说明本工具的兼容目标**，不表示任何形式的授权或认可。

### 2. 使用授权

本工具仅供你在**自己拥有或已获得明确授权管理**的网络与设备上使用。

- ✅ 仅管理你自己购买的小米路由器
- ✅ 仅管理你所在的家庭 / 办公局域网
- ✅ 用于备份、集中管理你自己有权访问的下载任务

**禁止**将本工具用于：

- ❌ 访问任何不属于你、未经授权管理的路由器或网络设备
- ❌ 绕过他人的访问控制、认证或权限机制
- ❌ 对他人网络进行未授权的扫描、探测或干扰
- ❌ 任何违反所在地法律法规的行为

因违反上述授权范围造成的一切后果，由使用者自行承担。

### 3. 凭据与数据

- 本工具的**管理密码**仅在内存中参与一次哈希运算，不落盘、不写日志、不上传到任何服务器；
- 工具**不需要**你的小米账号密码；
- 工具与路由器之间的通信**全部发生在你的局域网内**，不会经过任何第三方服务器；
- 但请注意：工具会读取**本机浏览器历史文件**以提取 stok。这是一个本地操作，
  仅在你主动点击对应按钮时发生。若你不希望此行为，请不要使用该功能。

### 4. 固件与第三方软件

- 本工具**不修改**路由器固件，不注入、不刷机、不解锁任何功能；
- 内置的 Node.js 运行时来自 [Node.js](https://nodejs.org) 官方发行版，
  遵循其独立的 MIT 许可证，许可证文本随包附带于 `runtime/LICENSE`；
- 打包脚本 `pack.py` 依赖 Python 3 标准库（`zipfile` / `hashlib`），遵循 PSF 许可证。

### 5. 责任限制

本工具按「现状」提供，**不做任何明示或默示的担保**，包括但不限于对适销性、
特定用途适用性、不侵权以及无 bug 的担保。

在任何情况下，项目的作者与贡献者均不对以下情形承担责任：

- 路由器固件升级导致功能失效或数据异常
- 误操作导致的任务重复、下载失败、存储异常
- 设备被他人入侵、网络环境不安全造成的安全事件
- 因违反第 2 条授权范围而引发的法律或纪律后果

**请务必先在路由器上做好重要数据的备份。** 本工具的作者不对任何数据损失负责。

### 6. 风险提示

小米路由器的管理后台在**连续 4 次密码错误**后会临时锁定登录。本工具已内置
保护：单次会话最多尝试 3 次，并在日志中记录剩余次数。请勿暴力试探密码。

---

## English version

### 1. Unofficial project

MiwifiDownload_Localweb is an **independent, community-developed tool**. It is not
affiliated with, authorized by, sponsored by, or endorsed by Xiaomi
Communications Co., Ltd.

All endpoints used by this tool are **undocumented local interfaces** embedded in
the Xiaomi router firmware. Xiaomi does not guarantee their stability — a
firmware update may change, break, or alter them at any time.

"Xiaomi", "MiWiFi" and related names and marks are trademarks of Xiaomi
Communications Co., Ltd., used here only to describe the compatibility target
of this tool.

### 2. Authorization

Use this tool **only** on networks and devices you own or are explicitly
authorized to administer.

- ✅ Managing a router you purchased yourself
- ✅ Managing your own home or office LAN
- ✅ Backing up and centrally managing download tasks you already have access to

**Prohibited:**

- ❌ Accessing any router or network device you do not own or are not
  authorized to administer
- ❌ Bypassing other people's access controls, authentication, or permissions
- ❌ Unauthorised scanning, probing, or interference with others' networks
- ❌ Anything unlawful in your jurisdiction

You bear all consequences arising from violating the scope above.

### 3. Credentials and data

- The **admin password** is used for a single in-memory hash operation. It is
  never written to disk, logged, or transmitted to any server.
- The tool does **not** require your Xiaomi account credentials.
- All communication with the router happens **inside your own LAN** and never
  passes through a third-party server.
- Note: the tool reads **local browser history files** to extract a session
  token. This is a purely local operation and only happens when you click the
  corresponding button. Skip that feature if you would rather it did not run.

### 4. Firmware and third-party software

- This tool does **not** modify router firmware. It does not inject, flash, or
  unlock anything.
- The bundled Node.js runtime comes from the official [Node.js](https://nodejs.org)
  distribution under its own MIT license, shipped alongside it as
  `runtime/LICENSE`.
- The packaging script `pack.py` uses only the Python 3 standard library
  (`zipfile`, `hashlib`), under the PSF license.

### 5. Limitation of liability

This tool is provided **"as is"**, without warranty of any kind, express or
implied, including but not limited to the warranties of merchantability,
fitness for a particular purpose, non-infringement and fitness.

In no event shall the authors or contributors be liable for:

- Loss of functionality or data anomalies caused by router firmware updates
- Duplicate tasks, failed downloads or storage anomalies caused by misuse
- Security incidents caused by an infected device or an insecure network
- Legal or disciplinary consequences from violating Section 2

**Back up important data on your router before use.** The authors of this
project accept no responsibility for data loss.

### 6. Risk notice

The Xiaomi router admin panel temporarily locks out login after **4 consecutive
incorrect passwords**. This tool ships with a safeguard: at most 3 attempts per
session, with the remaining count written to the log. Never brute-force the
password.
