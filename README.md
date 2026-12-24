# pi-provider-workbuddy

<p align="center">
  <b>把本机登录的 WorkBuddy（CodeBuddy）模型接入 pi —— 国内版与国际版两个 provider 并行注册，OAuth 扫码登录，模型目录带真实积分倍率，只读积分查询，账号池自动换号，国内版每日签到。</b>
</p>

---

## 功能

> **先说清楚「区域」**：插件同时接入**国内版**（provider `workbuddy`，网关 `copilot.tencent.com`）
> 和**国际版**（provider `workbuddy-global`，网关 `www.workbuddy.ai`）。两者是**完全独立的
> 两套账号、模型和积分**——同一个账号不能两边通用。下面的命令里，`cn` 指国内版、`global`
> 指国际版；**省略时默认国内版**。

- **双区域并行接入**：两个 provider 同时注册，各自持有凭据、目录与模型，互不干扰。哪个区域有账号，哪个区域的模型就出现在 pi 的模型选择器里。
- **登录即用**：`/login workbuddy` 扫码（国内版）或 `/login workbuddy-global` 网页登录（国际版），无需手动配置 API key。
- **自动发现桌面端登录**：已安装 WorkBuddy 桌面 App 的机器上，插件自动读取它的登录状态（**始终只读**，永远不会改动桌面端的凭据）。Windows 新版桌面端加密的凭据字段，通过调用已安装 App 自身的解密能力读取；App 未安装时如实报告，不会谎报「未登录」。
- **凭据归属分得清**：桌面端的登录态、导入的凭据、插件自己 `/login` 拿到的凭据，三者**会话归属不同**。上游的 refresh token 是一次性的——拿别人的 refresh token 去刷新，等于把别人的会话作废。所以插件**只刷新自己签发的那一份**；桌面端和导入的凭据一律只读，token 过期就如实说「过期了」，不会偷偷替别人续期。
- **凭据可以搬**：用 `/workbuddy.export` 导出本区的账号，到另一台机器上 `/workbuddy.import` 导入。导出文件是通行格式（JSON 数组，`access_token` / `refresh_token` / `uid` / `domain` / `expiresAt`），别的工具导出的文件也能导进来。
- **两台机器共用一份会话**：`WORKBUDDY_SHARED_AUTH_FILE` 指向一个两台机器都能读写的文件，两台就用同一对 token。刷新时在文件上加锁、只转一次、结果写回文件，另一台下次读到新的。
- **模型名内嵌积分倍率**：模型显示为 `GLM-5.3 · x0.79` 这样的形式，倍率完全来自上游目录，插件不写死也不猜。
- **只读积分查询**：`/workbuddy.status` 查看两个区域的登录状态、token 有效期、积分余额，以及国内版**今天有没有签到**，不花积分。多账号时会提示本区有几个账号，并指向 `/workbuddy.pool` 看全部。
- **账号池**：多账号时由账号池为每次请求挑号，失败自动换号；只有「账号级」的失败才换——请求不合法、模型繁忙、平台排队、渠道校验这四类不换，换号只会为同一个拒绝白烧一次配额。关掉则由你选的账号服务每一次请求，失败如实报错。
- **每日签到**：`/workbuddy.sign` 领取国内版（WorkBuddy CN）的每日签到积分。先查活动状态，活动进行中且今天未领才领取——重复执行不会重复领，也不会把「今天已签」报成失败。
- **自动签到**：开启后，pi 运行期间自动给账号池里的账号签到；启动时补签当天遗漏的。默认关闭——签到是账号上的真实写操作，由你决定要不要让插件代劳。
- **工具调用恢复**：上游偶尔把工具调用写进正文文本而不是结构化字段，插件按严格的四道闸（已闭合、名字已声明、请求有工具、无缺参）把它恢复成真正的工具调用；不满足条件的原样展示，从不猜测。
- **错误说得清楚**：排队时告诉你排在第几位；积分耗尽、模型负载高、登录失效各有各的提示，不把「模型忙」说成「余额不足」。

> **⚠️ 风险提示**：WorkBuddy 已开始限制非官方客户端请求，上游一旦收紧，本插件可能随时失效。每一次调用都消耗**你自己账号**的积分，按上游给出的倍率真实扣费——插件不提供账号、不共享凭据、不绕过计费。使用官方 WorkBuddy 客户端始终是最安全的选择，请自行评估账号风险后再安装。

## 安装

```bash
pi install git:github.com/guandaxia/pi-provider-workbuddy
```

安装完成后重启 pi（或运行 `/reload`），然后运行 `pi list` 确认 `pi-provider-workbuddy` 出现在列表里。

> **本 fork 是当前唯一安装来源。** npm 上的 `pi-provider-workbuddy` 是 0.2.0，
> 还没有账号池与自动签到这两项功能——从 npm 装会拿到旧版。本 fork 当前版本是 **0.3.0**。

**已经装过 npm 版？先删掉再装。** pi 按来源识别包：npm 包的身份是 `npm:<包名>`，
git 包的身份是 `git:<host>/<path>`，两者不同**不会自动去重**，同时留着会加载两份
插件（provider 重名、命令重复注册、模型目录打架）。

```bash
pi remove npm:pi-provider-workbuddy
pi install git:github.com/guandaxia/pi-provider-workbuddy
```

**网络不通？** git 包要能访问 GitHub。如果你的网络需要代理，给 git 配上就行——
git 自己读这个配置，不依赖进程继承环境变量：

```bash
git config --global http.proxy http://127.0.0.1:7890
git config --global https.proxy http://127.0.0.1:7890
```

装完之后 `pi update --extensions` 就能把 fork 更新到最新提交。

## 快速开始

### 1. 登录

两个 provider 都已注册，用 pi 的 `/login` 选择对应入口：

```text
/login workbuddy          # 国内版：弹出链接，浏览器打开后扫码
/login workbuddy-global   # 国际版：弹出链接，浏览器打开后网页登录
```

登录窗口会自动打开授权页；被浏览器拦截时复制链接手动打开即可。完成后插件自动拿到凭据并刷新模型目录。

> 也可以什么都不做：如果本机已登录 WorkBuddy 桌面 App，插件启动时会自动发现该账号。

### 2. 选模型

`/model` 里找 `WorkBuddy (CN)` 或 `WorkBuddy AI (Global)` 分组，模型名后面的 `· x0.79` 就是积分倍率。

没有账号的区域不会列出可发起请求的模型——列出来也只会点到就失败。登录对应区域后模型自动出现。

### 3. （可选）开启账号池与自动签到

只有一个账号时可以直接跳过这一步，插件照常用那一个账号。但**要享受自动签到**就得先做：

```text
/workbuddy.pool cn on        # 把已知账号放进国内版账号池
/workbuddy.pool.auto-sign on # 让插件在 pi 运行期间自动签到
/workbuddy.pool              # 确认状态
```

**顺序不能反**：自动签到只作用于池里的账号，池是空的就没有签到目标。
（国际版没有签到活动，不开这个开关。）

### 4. 日常命令

| 命令 | 区域 | 说明 |
| --- | --- | --- |
| `/workbuddy.status` | 两个区域 | 登录状态、凭据来源、token 有效期、积分余额、今日签到状态（不花积分）；多账号时提示去 `/workbuddy.pool` 看全部 |
| `/workbuddy.sign` | 国内版 | 领取今日签到积分；已签到 / 活动未开启会如实说明 |
| `/workbuddy.pool [on\|off\|add\|rm\|use <id>]` | 国内版（默认） | 账号池：开关、成员增删、选号；不带参数查看当前状态 |
| `/workbuddy.pool global ...` | 国际版 | 同上，作用于国际版账号池 |
| `/workbuddy.pool.sign` | 国内版 | 给账号池里**所有**账号签到 |
| `/workbuddy.pool.auto-sign [on\|off]` | 国内版 | 自动签到开关 |
| `/workbuddy.refresh` | 两个区域 | 从上游刷新模型目录并重载 |
| `/workbuddy.export [cn\|global]` | 默认国内版 | 把本区的账号凭据导出到 `~/.pi/agent/workbuddy/workbuddy-export.<区域>.json`（**桌面端的登录态不导出**） |
| `/workbuddy.import <路径> [cn\|global]` | 默认国内版 | 从凭据文件导入账号（通行格式）；导入的凭据只读，插件不刷新它 |
| `/workbuddy.share <路径> [cn\|global]` | 默认国内版 | 把插件自己的会话写进**共享文件**，两台机器共用同一对 token |
| `/workbuddy.logout [cn\|global]` | 两个区域 | 清除插件自己存的凭据（不影响桌面端登录）；不带参数默认清两个区域 |

**关于区域参数**：账号池**国内版和国际版各有一池，互不干扰**。
`/workbuddy.pool` 后面的 `cn` 是**区域名**，不是开关——`/workbuddy.pool cn on` 的意思是
「在**国内版**账号池上开启自动挑号」。`cn` 可以省略，省略就是国内版（默认）。

```text
/workbuddy.pool              # 等价于 /workbuddy.pool cn —— 看国内版账号池
/workbuddy.pool cn on        # 开启国内版账号池
/workbuddy.pool global on    # 开启国际版账号池
```

### 账号池

一台机器上往往登录过多个 WorkBuddy 账号。账号池把它们收在一起：勾选要用的账号，
再打开**启用账号池**，请求失败时自动换号接着跑。**每个区域（国内版 / 国际版）各有独立一池**，
成员与目标模型互不影响；**签到只有国内版有**。

```text
/workbuddy.pool              # 查看账号池（默认国内版）
/workbuddy.pool cn on        # 开启：由账号池为每次请求挑号
/workbuddy.pool cn off       # 关闭：你选的账号服务每一次请求，失败如实报错
/workbuddy.pool add <id>     # 把账号放进池（前 8 位 id）
/workbuddy.pool rm <id>      # 移出池
/workbuddy.pool use <id>     # 指定服务账号（池关闭时生效）
/workbuddy.pool.sign         # 给池里所有账号签到
```

**开关只控制「插件要不要自己决定」，不控制「你能不能操作」。** 关掉账号池，签到和测试
仍然可用——关掉的意思是「我手动来」，不是「什么都不许做」。

**换号判定**：请求本身不合法（400）、模型繁忙（14003）、平台排队（6020-6022）、
渠道校验（11128）这四类**不换号**——它们说的是请求或模型，换谁都是同一个拒绝，
每次尝试只会白烧一次配额。402 积分耗尽、429 限流、401 凭据失效、5xx 网关错误
才换下一个账号，因为这些说的是**这个账号**的状态。

**失败会被记下来**：撞上失败就写成该账号的测量，下一个请求直接从可用账号开始，
不会每次都撞同一个限流账号。请求级的失败不记——它说明不了账号的事。

**批量动作的空池拒绝**：一个成员都没勾选时，批量签到直接拒绝——那会花掉你没授权的积分。
但**单个请求不受影响**：空池时请求仍会用你已登录的账号发出。

### 自动签到

签到是账号上的**真实写操作**，所以默认关闭——由你决定要不要让插件代劳。开启后：

```
/workbuddy.pool.auto-sign on     # 开启
/workbuddy.pool.auto-sign off    # 关闭
```

**开启后会发生什么**：

- **pi 启动时补签当天遗漏的账号**——所以即使你昨晚就关掉了 pi，今天第一次打开也会把昨天漏的补上；
- **pi 运行期间定时检查**（仅国内版，国际版上游出厂就没有这个活动）。

**pi 退出后不继续跑。** pi 是交互式代理，进程只在会话期间活着，所以自动签到是「你打开 pi 的时候帮你签」，而不是常驻服务。漏签的风险由「启动时补签」兜底。

**只作用于账号池里勾选的账号**——池成员就是「允许花这个账号积分」的授权，没勾的账号不会被签。
所以想用自动签到，先确认账号在池里（`/workbuddy.pool` 看一眼）。

**幂等**：走的是和手动命令同一个流程，先查状态，已签的**不发写入请求**。所以重启、重试、定时器重复触发都不会重复领。

**多实例安全**：pi 的扩展是全局的，**同机每个 pi 实例都会跑自己的签到定时器**。插件给整个 tick 加了锁，并在**锁内重读状态**——所以第二个实例会看到第一个已经签完，直接跳过，不会重复请求、也不会把对方的记录覆盖掉。

### 手动签到（目前只有国内版）

```text
/workbuddy.sign      # 领取今天的签到积分
/workbuddy.status    # 看今天签到了没有
```

行为说明：

- **先问状态再领**：`/workbuddy.sign` 先查活动状态（`checkin-activity-status`，旧端点 `checkin-status` 作后备），活动进行中且今天未领才调 `daily-checkin`。所以它**幂等**，一天跑几次都只有第一次真正领取。
- **按北京时间算一天**：签到日以 UTC+8 划分（固定偏移，不依赖系统时区数据库）。
- **如实报告**：上游会区分「已签到（code 1001）」「账号不能参与（1002）」「活动已结束（1003）」，插件照原样转述，不把拒绝说成网络失败。
- **本地只记结论**：结果写在 `~/.pi/agent/workbuddy/workbuddy-checkin.json`，只存「哪天 / 结论 / 积分 / 连签天数」，**不存昵称也不存 token**。上游查不到状态时，`/workbuddy.status` 只会显示**当天**的本地记录，并明确标注是本地记录——没看到的一天绝不会被说成「已签到」。
- **国际版没有这个活动**：上游国际版出厂即关闭签到，`/workbuddy.sign global` 会直接说明，不浪费一次请求。

## 常见问题

**Q：同一个账号能在两台机器上同时用吗？**

**能，但两台必须共用同一份凭据文件，而且这台账号不能在别处登录。**

上游对每个账号只保留**一个活动会话**，而 refresh token 是**一次性**的。所以：

- **两台各存一份**（各 `/login` 一次，或各拷一份）→ **不行**。两份是不同的会话，后登录的会作废先登录的；两份凭证里的 refresh token 也互相作废。实测：mac 上 `/login` 之后，Windows 桌面端那份 token 就开始 401，而文件里的 `expiresAt` 还写着 2027-01-20（**光看过期时间判断不出来，必须真发一次请求**）。
- **两台共用一个文件** → **可以**。文件里只有一对 token，刷新时加锁只转一次、结果写回文件，两台都读到同一对。

第二种是唯一真正可行的两台同账号方案。做法：

```text
# 在有账号的那台上：
/workbuddy.share ~/Dropbox/wb-auth.cn.json cn
```

```text
# 在另一台上（路径是它自己那边的，同一个同步盘文件）：
/workbuddy.share ~/Dropbox/wb-auth.cn.json cn
```

**这个命令会把路径记住**（存在 `~/.pi/agent/workbuddy/shared-auth.json`），重启后仍然有效，**不需要设环境变量**。

如果你更想用环境变量（比如路径每个 shell 不一样），它仍然可用，优先级高于记住的设置：

```bash
export WORKBUDDY_SHARED_AUTH_FILE=~/Dropbox/wb-auth.cn.json
```

> **共享文件还没同步到时，插件不会启用共享模式**——它会继续用桌面端或 `/login` 的会话。因为「路径记住了」但「文件还没到」的情况下，硬切到共享模式会让你从一个能用的状态掉进一个不能用的状态。

> ### ⚠️ 这个账号不能在别处登录
>
> 共享文件解决的是「两台机器不要各存一份」，**解决不了「第三个客户端登录」**。上游是账号级单会话：
>
> | 发生的事 | 结果 |
> | --- | --- |
> | 桌面端重新登录 | 共享文件里的会话作废（`12153 invalid_grant`） |
> | 网页端重新登录 | 同上 |
> | 另一台机器 `/login` | 同上——所以 mac 上**不要** `/login` |
> | 桌面端**保持登录不重登** | 两台可以一直用 |
>
> 你的桌面端今天自己掉过 3 次登录（每次 `auth.loss` → `auth.recovery`），每次重登都会作废插件这份。所以：**桌面端要么别登这个账号，要么让它登了之后就别再掉线**（升级、切换账号、退出登录都会触发）。
>
> 共享文件里放的必须是**插件自己 `/login` 拿到的那一份**，不能是桌面端那个文件——桌面端的 refresh token 属于桌面 App，插件刷新它会把桌面 App 也作废。

> **别用桌面端那个文件做共享文件。** 它的 refresh token 属于桌面 App，插件拿它刷新会把桌面 App 踢下线（`12153 invalid_grant`）。共享文件里放的应该是**插件自己 `/login` 拿到的那一份**。

**Q：把 Windows 的登录凭据复制到 mac 行不行？**

分两种：

- **复制插件自己的凭据**（`~/.pi/agent/workbuddy/` 下的明文 JSON）：技术上能跨平台，但两台机器共用同一个 refresh token，谁先刷新谁的对手就死。而且上游是账号级单会话，复制过去也活不长。**要两台同时活，用上面那个共享文件。**
- **复制桌面端那个 `workbuddy-desktop.info`**：不建议。它是 5.6.0 起的加密格式，密钥只能由**本机**的 WorkBuddy App 提供；mac 上没装 App 就解不开（装了也要两个版本的密钥一致才行）。而且那份会话随时可能已经被另一处登录作废。

跨机器搬运（**不要求同时在线**）用插件自己的导出/导入：

```text
/workbuddy.export cn        # 在有凭据的机器上导出
# 把 ~/.pi/agent/workbuddy/workbuddy-export.cn.json 传到另一台
/workbuddy.import <路径> cn  # 在另一台机器上导入
```

导入的凭据是**只读**的：它的 refresh token 属于签发它的那次会话，插件不会去刷新它（刷新会作废那次会话）。token 真正过期时，重新在目标机器上 `/login` 一次。

**Q：不用桌面端，能不能彻底关掉对它的探测？**

能。设环境变量：

```bash
WORKBUDDY_IGNORE_DESKTOP=1
```

插件就不再读桌面端的登录文件，也不去探测 App 的安装位置。适合不装 WorkBuddy 桌面 App 的机器。

**Q：两台机器怎么共用一个账号？**

用共享文件。详见上面「同一个账号能在两台机器上同时用吗」。要点：

```text
# 两台机器上各跑一次（路径是各自那边的同一个同步盘文件）
/workbuddy.share ~/Dropbox/wb-auth.cn.json cn
```

路径会被记住，不需要设环境变量（`WORKBUDDY_SHARED_AUTH_FILE` 仍然可用，优先级更高）。

共享文件里必须是**插件自己 `/login` 拿到的那一份**会话，不能是桌面端那个文件——桌面端的 refresh token 属于桌面 App，插件刷新它会把它踢下线。

**Q：启动时报「No API key found for workbuddy」？**

还没有登录。运行 `/login workbuddy`（国内版）或 `/login workbuddy-global`（国际版）。这是 pi 对未认证 provider 的标准提示，不代表插件没装好。

**Q：桌面端明明登录了，插件却说未登录？**

运行 `/workbuddy.status`，未登录区域会列出探测过的每一条路径和跳过原因（不存在 / 读不了 / 字段已加密拿不到密钥 / 属于另一个地区）。常见情况：

- **字段已加密且拿不到密钥** → 需要已安装的 WorkBuddy 桌面 App 在场（插件通过它自身的解密能力读凭据），确认 App 已安装且版本较新；
- **属于另一个地区** → 登录信息是真实可用的，只是挂在另一个区域下，用对应的 `/login` 入口即可。

插件通过卸载注册表定位 App 的安装目录，所以**装在非默认盘符（如 `E:\Program Files\workbuddy`）也能找到**。
如果仍然读不到凭据，可以用环境变量直接指定：

```bash
WORKBUDDY_APP_EXECUTABLE="E:\Program Files\workbuddy\versions\<版本>\WorkBuddy-app.exe"
```

注意要用 `versions/<版本>/WorkBuddy-app.exe`（真正的 Electron 二进制），而不是根目录的 `WorkBuddy.exe`——后者只是启动器，无法直接应答密钥请求。

**Q：国际版报错「该账号属于国内版」或反过来？**

两个区域的凭据互不通用（国际版还有 `workbuddy.ai` 与 `codebuddy.ai` 两个品牌域名的区分），请用对应区域的 `/login` 入口重新登录。

**Q：模型请求返回渠道校验错误（code 11128）？**

这是上游网关对请求内容的指纹校验，与账号、积分、网络都无关，换账号也不会改变结果。插件已对已知的第三方 agent 提示词做归一化处理；如果仍被拦截，请到 [Issues](https://github.com/guandaxia/pi-provider-workbuddy/issues) 反馈。

**Q：插件会把我的凭据传到哪里？**

凭据只在本机流转：桌面端文件只读，刷新得到的 token 写在 `~/.pi/agent/workbuddy/` 下，请求只发往 WorkBuddy 自己的网关。插件没有任何遥测，也不经过任何第三方服务器。

**Q：`/workbuddy.status` 说「不花积分」，它会不会改我的账号？**

不会花积分——它只读状态和余额。但它**会**在 token 临近过期时顺手刷新一次并把新 token 写进本地文件（刷新本身是免费的，不消耗积分）。这是为了让你看到的状态是准的；不刷新的话，你看到的可能是「已过期」而实际上还能用。

## 工作原理

```text
pi（openai-completions 内建实现）
  → 自定义 fetch 覆盖层：
      · prepareChatBody：强制 stream:true、tool_choice 压平、
        developer→system、保证 system 头、已测得的渠道指纹前置中性头
      · WorkBuddy 头：Bearer token、会话身份三件套（每请求现生成）、
        CLI UA、X-User-Id / X-Enterprise-Id / X-Domain
      · 账号池：池开启时按排序选账号；失败后先分类，
        只有「账号级」的失败才换下一个并重建 URL 与头
  → 国内版 https://copilot.tencent.com/v2/chat/completions
    国际版 https://www.workbuddy.ai（或 codebuddy.ai，按凭据域路由）
  → SSE 流过 DSML 恢复缓冲（见「工具调用恢复」）
  → 错误分类：排队（6020-6022，报位次并禁止无意义重试）、积分耗尽（14018）、
    模型负载（14003，可自动重试）、会话失效（12153）、账号受限（11140 + 措辞）、
    渠道指纹（11128）、上下文超长（11115 → pi 可识别的溢出标记，触发压缩自救）

模型目录：/v3/config（App 通道 UA；国内版失败时降级 /v2 旧文档）
积分查询：/v2/billing/meter/get-user-resource（企业席位走企业表）
每日签到：/v2/billing/meter/checkin-activity-status → /v2/billing/meter/daily-checkin（国内版）
自动签到：同一组接口，session_start 补签 + 定时器（1/2/5/15 分钟退避，之后 30 分钟心跳）
```

更多实现细节：

- **会话归属（owner）**：凭据带一个归属标记，说明这份 token 属于哪次会话——`plugin`（插件自己 `/login` 签发的）、`desktop`（桌面 App 的）、`import`（用户导入的）、`unknown`（说不清的旧记录）。归属决定两件事：**能不能续期**（只有 `plugin` 能）和**谁优先服务**（用户显式登录/导入的会话优先于被动读到的桌面文件）。归属随凭据一起写进文件，重启后不会丢。
- **只读 ≠ 安全**：插件一直只读桌面端的凭据文件，从不写它。但上游的 refresh token 是**一次性**的——拿桌面端那份 refresh token 去刷新，上游会把桌面端的会话作废（桌面端随后 12153 登出），而插件写自己的副本继续用。所以「不碰别人的文件」不等于「不抢别人的会话」：非 `plugin` 归属的凭据一律不续期。
- **单会话**：上游对每个账号只保留一个活动会话，后登录的作废先登录的。桌面端文件里的 `expiresAt` 判断不出会话是否已被作废——实测被吊销的会话，`expiresAt` 仍写着 2027-01-20，实际请求却是 401。
- **刷新是破坏性的，而且会连坐**：refresh token 一次性轮换，且上游做**重用检测**——同一令牌族里有任何一方提交了已被轮换过的旧 token，**整族作废**。因此刷新前会先检查文件里是不是已经有更新的一代，有就采纳而不刷新；这个检查在**文件锁内**再跑一遍（等锁期间可能已被别的实例轮换过）。共享模式用共享文件当锁，非共享模式用插件目录下的固定锁文件——因为 pi 的扩展是全局的，**同机每个 pi 实例都会加载本插件、都会碰这个账号**。签到后 vault 里旧的副本会被替换掉，不给下一个实例留地雷。

- **思考档位**：只映射上游为该模型声明过的档位；`off` 档位只在模型声明可关闭思考、且不在实测拒绝名单（9 个模型对 `reasoning_effort: "off"` 回 400，勾上等于每次压缩摘要都失败）时提供。
- **图片输入**：按厂商文档核验表判定，而不是上游平台侧的 `supportsImages` 声明（真实数据里它对纯文本模型也是 `true`）；未核实的模型不声明 image 输入。
- **上下文超长**：上游 11115 的错误信息是中文而 pi 的溢出检测读英文，错误消息前置 `prompt is too long (upstream code 11115)`，让 pi 的压缩自救能触发。
- **桌面端凭据**：App 把 token 加密存放，密钥只能由 App 自己提供。插件先从卸载注册表定位安装目录（因此支持非默认盘符），再在 `versions/<版本>/` 里找到真正的 Electron 二进制 `WorkBuddy-app.exe` 并向它索取密钥；根目录的 `WorkBuddy.exe` 只是启动器，无法应答。**读到了不等于能续期**——见下。

## 从源码构建

```bash
git clone https://github.com/guandaxia/pi-provider-workbuddy.git
cd pi-provider-workbuddy
npm install
npm run typecheck   # 类型检查
npm test            # 单元测试
npm run build       # 构建到 dist/
```

## 致谢

上游协议（端点、线格式、错误码、渠道闸、DSML 恢复的四道闸纪律）与大量实测结论来自 [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)（MIT），该项目致谢 corrinehu/dsh-workbuddy-connect、Sliverkiss/workbuddy2api 与 hawklithm/workbuddy2api（均 MIT）。感谢这些项目的作者把测量记录写得如此完整。

账号池的换号判定与自动签到的调度规则同样参考了该项目的实测行为。

## 免责声明

本项目与腾讯 / WorkBuddy / CodeBuddy 官方没有任何关联，也不是官方客户端。使用本插件产生的一切账号后果（限流、限制、封禁等）由使用者自行承担。

## License

[MIT](LICENSE)
