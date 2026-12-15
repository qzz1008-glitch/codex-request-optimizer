"use strict";

// The desktop supplies its saved choice before paint. Storage also keeps the
// tray in sync and covers hot-reloaded pages hosted by an older desktop.
globalThis.uiAppearance = (() => {
  const meta = document.querySelector?.('meta[name="color-scheme"]');
  const storageKey = "packet-inspector-theme";
  const saved = meta?.getAttribute("data-saved-theme");
  const system = meta && globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  const normalize = value => value === "dark" || value === "system" ? value : "light";
  let theme = "light", preview = null, dark = false;
  function render() {
    if (!meta) return;
    const active = preview ?? theme;
    const nextDark = active === "dark" || (active === "system" && !!system?.matches);
    meta.content = active === "system" ? "light dark" : active;
    document.documentElement.toggleAttribute("data-system-dark", active === "system" && nextDark);
    if (nextDark !== dark) {
      dark = nextDark;
      globalThis.dispatchEvent(new Event("inspector-appearance-change"));
    }
  }
  let initial = saved;
  if (meta) {
    if (!initial) try { initial = localStorage.getItem(storageKey); } catch (_) {}
    theme = normalize(initial);
    render();
    system?.addEventListener("change", render);
    globalThis.addEventListener("storage", event => {
      if (event.key === storageKey) {
        theme = normalize(event.newValue);
        render();
      }
    });
  }
  function previewTheme(value) {
    preview = value === null ? null : normalize(value);
    render();
  }
  function setTheme(value) {
    theme = normalize(value);
    previewTheme(null);
    try { localStorage.setItem(storageKey, theme); } catch (_) {}
  }
  return {
    get theme() { return theme; },
    get activeTheme() { return preview ?? theme; },
    get dark() { return dark; },
    persistent: !!saved,
    previewTheme,
    setTheme
  };
})();

const uiI18n = (() => {
  const english = {
    "接入管理":"Connection management",
    "本机 Codex 接入":"Local Codex connection",
    "断开本机 Codex":"Disconnect local Codex",
    "接入本机 Codex":"Connect local Codex",
    "服务器接入":"Server connections",
    "接入后，本软件将转发、记录和优化本机的 Codex 请求。":"Connect to forward, record and optimize Codex requests on this computer.",
    "接入 WSL":"Connect WSL",
    "断开 WSL":"Disconnect WSL",
    "WSL 未运行，请先启动该发行版。":"This WSL distribution is stopped. Start it before continuing.",
    "WSL 操作超时，请检查该发行版的运行状态。":"The WSL operation timed out. Check whether the distribution is running.",
    "无法确认 Codex 控制套接字属于当前 WSL 用户和配置目录。":"Could not verify that the Codex control socket belongs to this WSL user and configuration directory.",
    "无法确认 Codex 后台进程属于当前 WSL 用户。":"Could not verify that the Codex backend belongs to this WSL user.",
    "当前 WSL 用户的环境中找不到 Codex 命令。":"The Codex command is unavailable to this WSL user.",
    "WSL 登录账号或 Codex 配置目录已变化，请重新确认操作。":"The WSL user or Codex configuration directory changed. Confirm the operation again.",
    "将重载该发行版当前用户的 Codex 后台，正在执行或排队的任务可能中断。":"Reload Codex for the current user in this distribution. Running and queued tasks may be interrupted.",
    "将验证该发行版与本机中转的连接，备份并更新其 Codex 配置。":"Verify the connection to the local relay, then back up and update Codex settings in this distribution.",
    "该发行版的 Codex 请求将停止通过本软件转发，其他设备不受影响。":"Stop forwarding Codex requests from this distribution. Other devices will be unaffected.",
    "仅重新连接该发行版的 Codex，中转服务保持运行。":"Only Codex in this distribution will reconnect. The relay will keep running.",
    "配置变更后，请重新连接该发行版的 Codex。":"Reconnect Codex in this distribution to apply changes.",
    "本机接入状态暂不可用。":"Local connection status is unavailable.",
    "配置待生效，请重启 ChatGPT App。":"Configuration is pending. Restart the ChatGPT App to apply it.",
    "待重连生效设置：":"Settings requiring reconnection:",
    "容量重试次数":"Capacity retry limit",
    "设置项未记录":"Settings not recorded",
    "重连结果未确认":"Reconnection unconfirmed",
    "重新连接 Codex":"Reconnect Codex",
    "现在重新连接 Codex？":"Reconnect Codex now?",
    "重连":"Reconnect",
    "立即重连":"Reconnect now",
    "稍后重连":"Reconnect later",
    "正在重新连接…":"Reconnecting…",
    "确认重新连接":"Confirm reconnect",
    "重载此服务器当前账号的 Codex 后台，使配置生效。":"Reload the Codex backend for the current account on this server to apply configuration changes.",
    "将重载所选服务器当前账号的 Codex 后台，使配置生效。该账号正在执行或排队的任务可能中断。":"Reload the Codex backend for the current account on the selected server. Running or queued tasks for this account may be interrupted.",
    "ChatGPT 将短暂断开该服务器并尝试自动恢复连接。中转服务保持运行。":"ChatGPT will briefly disconnect from this server and try to reconnect automatically. The relay will keep running.",
    "Codex 后台已重载，等待 ChatGPT 恢复连接。":"The Codex backend has reloaded. Waiting for ChatGPT to reconnect.",
    "远程 Codex 不支持原生后台重载，请在 ChatGPT 中重新连接此服务器。":"The remote Codex does not support native backend reload. Reconnect this server in ChatGPT.",
    "本次 SSH 登录找不到 Codex 命令。":"The Codex command is unavailable in this SSH session.",
    "无法读取远程 Codex 后台状态。":"Could not read the remote Codex backend status.",
    "远程 Codex 后台尚未就绪，请等 ChatGPT 恢复连接后再试。":"The remote Codex backend reported that it was not ready. Wait for ChatGPT to reconnect before trying again.",
    "远程 Codex 后台未报告控制套接字地址。":"The remote Codex backend did not report a control socket address.",
    "无法读取远程 Codex 的控制套接字或进程信息。":"Could not read the remote Codex control socket or process information.",
    "无法确认远程 Codex 守护进程使用的可执行文件。":"Could not verify the executable used by the remote Codex daemon.",
    "无法确认远程 Codex 控制套接字属于当前 SSH 账号和配置目录。":"Could not verify that the remote Codex control socket belongs to this SSH account and configuration directory.",
    "无法确认远程 Codex 后台进程属于当前 SSH 账号。":"Could not verify that the remote Codex backend process belongs to this SSH account.",
    "远程 Codex 后台未通过 WebSocket 握手检查。":"The remote Codex backend failed the WebSocket handshake check.",
    "无法通过控制套接字连接远程 Codex 后台。":"Could not connect to the remote Codex backend through its control socket.",
    "远程 Python 环境缺少安全重载 Codex 所需的进程接口。":"The remote Python environment lacks the process interfaces required to reload Codex safely.",
    "远程后台进程与本次 SSH 登录找到的 Codex 命令不一致。":"The remote backend is running a different Codex executable than the one found in this SSH session.",
    "远程 Codex 后台未通过 Unix 套接字启动参数检查。":"The remote Codex backend failed validation of its Unix socket launch arguments.",
    "远程 Codex 后台的配置目录与当前连接不匹配。":"The remote Codex backend uses a different configuration directory from this connection.",
    "远程 Codex 后台未注册重载所需的 SIGHUP 处理程序。":"The remote Codex backend has no SIGHUP handler for reloading.",
    "远程 Codex 后台未注册重连所需的 SIGTERM 处理程序。":"The remote Codex backend has no SIGTERM handler for reconnecting.",
    "远程 Codex 后台进程刚发生变化，请等 ChatGPT 恢复连接后再试。":"The remote Codex backend process just changed. Wait for ChatGPT to reconnect before trying again.",
    "Codex 原生后台命令失败：":"The native Codex backend command failed: ",
    "Codex 原生后台返回内容过大，未确认重连结果。":"The native Codex backend response is too large. Reconnection is unconfirmed.",
    "Codex 原生后台未返回有效状态。":"The native Codex backend did not return valid status.",
    "Codex 原生后台未确认重载完成，请刷新状态后检查。":"The native Codex backend did not confirm the reload. Refresh to check.",
    "Codex 原生后台尚未就绪，请刷新状态后检查。":"The native Codex backend is not ready yet. Refresh to check.",
    "Codex 配置过大，无法确认重连范围。":"The Codex configuration is too large to confirm the reconnection scope.",
    "Codex 已重载，但配置又有变化，请再次重新连接。":"Codex reloaded, but configuration changed again. Reconnect once more.",
    "Codex 已重载，待生效提醒尚未确认，请刷新状态后检查。":"Codex reloaded, but pending configuration notices are unconfirmed. Refresh to check.",
    "重连结果未确认，请刷新状态后检查；待生效提醒已保留。":"Reconnection is unconfirmed. Refresh to check; pending configuration notices have been retained.",
    "远程 Codex 旧后台退出超时，待生效提醒已保留。":"The previous remote Codex backend timed out while shutting down. The pending configuration notice has been retained.",
    "请选择一台服务器重新连接 Codex。":"Select one server to reconnect Codex.",
    "服务器未确认 Codex 重载结果，请刷新状态后检查。":"The server did not confirm the Codex reload. Refresh to check.",
    "当前运行版本不支持设备接入管理，请更新 EXE 后使用。":"Update the EXE to use device connection management with the running version.",
    "确认接入范围":"Confirm connection scope",
    "本机":"Local",
    "接入服务器":"Connect server",
    "断开服务器":"Disconnect server",
    "已断开":"Disconnected",
    "待检查":"Not checked",
    "正在断开…":"Disconnecting…",
    "正在检查…":"Checking…",
    "正在执行…":"Applying…",
    "请重启 ChatGPT App":"Restart ChatGPT App",
    "请重新连接远程 Codex":"Reconnect remote Codex",
    "部分配置未完成，请检查此设备的接入详情。":"Some configuration changes are incomplete. Check this device's connection details.",
    "重试":"Retry",
    "无法读取设备接入状态。":"Could not read device connection status.",
    "设备状态已变化，请刷新后检查操作结果。":"Device status changed. Refresh to check the result.",
    "设备列表已变化，请重新确认影响范围。":"The device list changed. Confirm the scope again.",
    "未能确认操作已开始，请刷新状态后检查。":"Could not confirm the operation started. Refresh the status to check.",
    "软件会先验证连接，再备份并更新此服务器的 Codex 配置。":"The optimizer verifies the connection, then backs up and updates this server’s Codex configuration.",
    "将恢复此服务器的原始出口并开启 Codex 原生压缩。中转服务保持运行。":"Restore the original endpoint on this server and enable native Codex compression. The relay keeps running.",
    "配置变更后，请重新连接该服务器的 Codex。":"Reconnect to Codex on this server to apply configuration changes.",
    "未找到 OpenSSH 客户端。":"OpenSSH client was not found.",
    "无法启动 OpenSSH 客户端。":"Could not start the OpenSSH client.",
    "SSH 状态检查超时。":"SSH status check timed out.",
    "操作结果未确认，请刷新状态后检查。":"The result is unconfirmed. Refresh the status to check.",
    "服务器返回内容过大，未确认接入状态。":"The server response is too large. Connection status is unconfirmed.",
    "服务器未返回接入状态，请确认已安装中转软件和 Python 3。":"The server did not return connection status. Check that the relay and Python 3 are installed.",
    "服务器返回的接入状态无效。":"The server returned invalid connection status.",
    "未找到对应的远程中转服务，请确认服务已运行且使用当前 SSH 用户的 Codex 配置。":"No matching remote relay was found. Check that it is running and uses the current SSH user's Codex configuration.",
    "接入配置未完全更新，请查看设备状态。":"Connection configuration is incomplete. Check the device status.",
    "无法建立 SSH 请求转发，请检查 SSH 是否允许远程端口转发。":"Could not establish SSH request forwarding. Check whether SSH remote port forwarding is allowed.",
    "SSH 登录使用的 Codex 配置目录已变化。":"The Codex configuration directory for this SSH login has changed.",
    "SSH 登录账号或 Codex 配置目录已变化，请重新确认操作。":"The SSH account or Codex configuration directory changed. Confirm the operation again.",
    "远程 Codex 配置已变化，请重新尝试。":"The remote Codex configuration changed. Try the operation again.",
    "服务器未返回接入状态，请检查 SSH 登录及系统的 Python 3。":"The server did not report a status. Check the SSH login and availability of Python 3.",
    "远程 provider 指向服务器本地服务，Windows 中转无法直接访问。":"The remote provider points to a server-local service that the Windows relay cannot reach.",
    "旧中转的路由缺少原上游记录，远程配置未修改。":"The legacy relay route is missing its original upstream. The remote configuration was left unchanged.",
    "无法读取 Codex 已保存的服务器列表。":"Could not read the servers saved in Codex.",
    "接入操作或设备列表无效。":"Invalid connection action or device list.",
    "接入设备列表无效。":"Invalid connection device list.",
    "服务正在退出，请稍后重试。":"The service is exiting. Try again shortly.",
    "所选设备正在检查或修改接入配置，请稍后重试。":"The selected devices are checking or changing configuration. Try again shortly.",
    "Linux 版请通过替换安装包更新":"Update the Linux version by replacing its application package",
    "重启期间将短暂中断请求转发，正在进行的请求可能失败。":"Request forwarding will briefly stop. Requests in progress may fail.",
    "服务恢复后可继续对话，未完成的请求可重新发送。":"Continue chatting once the service recovers. You can resend unfinished requests.",
    "正在重启…":"Restarting…",
    "无法读取中转服务状态，请稍后重新点击“重启服务”。":"Could not read the relay status. Click Restart service again shortly.",
    "重启请求已失效，请重新从托盘点击“重启服务”。":"The restart request expired. Select Restart service from the tray again.",
    "正在处理重启请求，请稍候。":"A restart request is being processed. Please wait.",
    "服务状态已变化，请重新从托盘点击“重启服务”。":"The service instance changed. Select Restart service from the tray again.",
    "未能确认服务重启，请稍后重试。":"Could not confirm the service restart. Please try again shortly.",
    "接入同步":"Connection synchronization",
    "查看待生效配置与接入详情":"View pending changes and connection details",
    "待生效项目":"Pending changes",
    "待重启 ChatGPT 生效设置：{items}":"Settings pending a ChatGPT restart: {items}",
    "本软件：{items}":"This app: {items}",
    "WSL：{items}":"WSL: {items}",
    "本软件 → ChatGPT App：{items}":"This app → ChatGPT App: {items}",
    "配置生效状态":"Configuration status",
    "暂无待生效项目；新请求使用已保存的配置":"No pending changes. New requests use the saved configuration",
    "完成上述操作后再确认；确认只清除提醒":"Confirm after completing the steps above. This only clears the reminder",
    "检测到 ChatGPT 重启后自动清除提醒。未检测到时可手动确认 {confirm}":"Restart detection clears the reminder automatically. Select {confirm} if needed",
    "重启后可选择 {confirm}，清除提醒":"After restarting, select {confirm} to clear the reminder",
    "通过本软件重连 WSL 后，自动清除对应提醒":"Reconnecting WSL here clears its reminder automatically",
    "ChatGPT 已重启":"ChatGPT restarted",
    "WSL 已重新连接":"WSL reconnected",
    "网络连接":"Network connections",
    "出口代理":"Outbound proxy",
    "代理模式":"Proxy mode",
    "自动":"Auto",
    "手动":"Manual",
    "重新检测":"Detect again",
    "代理地址":"Proxy address",
    "代理地址无效":"Invalid proxy address",
    "直接连接":"Direct connection",
    "检测到 PAC/自动发现。转发依照 HTTP/HTTPS 代理配置":"PAC/auto-discovery detected. Forwarding uses the HTTP/HTTPS proxy configuration",
    "ALL_PROXY 未用于转发，请配置 HTTP/HTTPS 代理":"ALL_PROXY is not used for forwarding. Configure an HTTP/HTTPS proxy",
    "代理检测失败：":"Proxy detection failed: ",
    "请填写 HTTP 或 HTTPS 代理地址。":"Enter an HTTP or HTTPS proxy address.",
    "代理地址不能包含空格或控制字符。":"Proxy addresses cannot contain spaces or control characters.",
    "代理地址不能包含账号或密码。":"The proxy address cannot contain a username or password.",
    "代理地址无效，仅支持 HTTP 或 HTTPS 代理。":"Invalid proxy address. Only HTTP and HTTPS proxies are supported.",
    "无法读取已保存的代理配置，请重新保存代理设置。":"Cannot read the saved proxy configuration. Save the proxy settings again.",
    "代理设置无效。":"Invalid proxy settings.",
    "请选择自动检测或手动配置。":"Choose auto detection or manual configuration.",
    "代理例外列表无效。":"Invalid proxy bypass list.",
    "测试":"Test",
    "测试代理":"Test proxy",
    "测试当前配置，不保存；不发送对话或 Codex 登录凭据":"Test the current configuration without saving, sending a conversation, or providing Codex login credentials",
    "测试中…":"Testing…",
    "已连通":"Reachable",
    "响应异常":"Bad reply",
    "连接失败":"Failed",
    "测试超时":"Timed out",
    "需重测":"Retest",
    "测试失败":"Test failed",
    "代理测试正在进行，请稍后重试。":"A proxy test is already running. Try again shortly.",
    "ChatGPT 待重启":"ChatGPT needs a restart",
    "本软件待重启":"This app needs a restart",
    "ChatGPT 与本软件待重启":"ChatGPT + this app: restart",
    "WSL 待重新连接":"WSL reconnect pending",
    "接入提醒":"Connection",
    "接入详情":"Connection details",
    "接入状态":"Connection status",
    "已断开":"Disconnected",
    "已修复":"Repaired",
    "共享额度来源":"Shared quota source",
    "WSL 配置":"WSL configuration",
    "先重启优化器，再重启 ChatGPT App":"Restart Optimizer, then ChatGPT App",
    "先重启本软件，再重启 ChatGPT App":"Restart this app, then ChatGPT App",
    "重启本软件后生效":"Restart this app to apply",
    "重启本软件与 ChatGPT App 后生效":"Restart this app and ChatGPT App to apply",
    "重启本软件后，状态会自动更新":"Status updates automatically after restarting this app",
    "缓存目录":"Cache directory",
    "请先重启请求优化器应用新端口，再重启 ChatGPT App。":"Restart Request Optimizer to apply the new port, then restart ChatGPT App.",
    "重新连接 WSL 会话后生效":"Reconnect the WSL session to apply",
    "待生效状态暂不可用":"Pending status unavailable",
    "待生效记录无法保存或读取，请勿据此判断配置已生效。":"Cannot save or read pending changes. Configuration may still need a restart.",
    "待生效记录尚未保存，请稍后重试。":"Pending changes have not been saved. Please try again shortly.",
    "配置又有变更，请确认最新待生效项目后重试。":"Configuration changed again. Review the latest pending changes and try again.",
    "WSL Codex 配置：重新连接 WSL 会话后生效":"WSL Codex configuration: reconnect the WSL session to apply",
    "当前未接入，无需同步。":"Disconnected; there is no active connection to synchronize.",
    "WSL 启动后会自动同步。":"WSL will synchronize automatically after it starts.",
    "接入异常":"Connection issue",
    "状态异常":"Status issue",
    "查看待生效配置或接入错误":"View pending settings or connection errors",
    "接入配置同步失败":"Connection configuration could not be synchronized",
    "上游配置不支持接入":"This upstream configuration cannot be connected",
    "WSL 接入失败":"WSL could not be connected",
    "WSL 配置尚未恢复。":"The WSL configuration has not been restored.",
    "会话提供商配置迁移失败":"Failed to migrate the chat provider configuration",
    "会话提供商配置存在冲突，未自动迁移。":"Conflicting chat provider configurations were not migrated automatically.",
    "点击打开日志目录":"Click to open the log folder",
    "日志目录：{path}":"Log folder: {path}",
    "正在检查接入配置…":"Checking connection configuration…",
    "部分配置未能自动同步。请查看详情并重新检查，无需手动断开再接入。":"Some settings could not be synchronized. Review the details and check again; disconnecting and reconnecting is unnecessary.",
    "已保留原来的接入状态。请完全退出并重新打开 ChatGPT App。":"Your connection choice was preserved. Fully quit and reopen ChatGPT App.",
    "已变更的配置需重启 ChatGPT App。":"Restart ChatGPT App to apply the changed configuration.",
    "重新检查":"Check again",
    "稍后处理":"Handle later",
    "知道了":"Got it",
    "WSL Codex 配置":"WSL Codex configuration",
    "未找到该 WSL 用户的 Codex 配置。":"No Codex configuration was found for this WSL user.",
    "WSL 无法访问本机中转，未修改配置。":"WSL cannot reach the local relay. Its configuration was not changed.",
    "WSL 连接到其他服务，未修改配置。":"WSL reached a different service. Its configuration was not changed.",
    "WSL 配置待恢复，请启动该发行版后再次接入并断开。":"WSL restoration is pending. Start the distribution, then connect and disconnect again.",
    "WSL 操作失败，请查看接入诊断。":"The WSL operation failed. Check the connection diagnostics.",
    "WSL {distribution} 已接入。":"WSL {distribution} connected.",
    "WSL {distribution} 已恢复。":"WSL {distribution} restored.",
    "美元":"USD",
    "最低 1 美元。":"Minimum USD 1.",
    "额度应为 1 到 1,000,000 美元。":"The budget must be between USD 1 and USD 1,000,000.",
    "已用额度应为 0 到 1,000,000 美元。":"Used quota must be between USD 0 and USD 1,000,000.",
    "已用额度":"Used quota",
    "只能修改额度凭据的已用额度。":"Used quota can only be edited for quota credentials.",
    "当前后台不支持修改已用额度，请更新软件。":"This backend does not support editing used quota. Update the app.",
    "期限至少为一天，也可选择无期限。":"Expiry must be at least one day away, or have no expiry.",
    "共享额度现按美元设置，请更新客户端。":"Shared quota now uses USD budgets. Update your client.",
    "共享时长不在允许范围。":"The sharing duration is outside the allowed range.",
    "上次共享已结束，已恢复原连接。请重新加载 Codex 配置。":"The previous share ended and the original connection was restored. Reload Codex configuration.",
    "共享配置":"Sharing configuration",
    "共享额度":"Shared quota",
    "共享网络":"Shared network",
    "额度 · 借出":"Quota · Lend",
    "最近用量统计":"Recent usage",
    "复制凭据":"Copy credential",
    "拖动排序":"Drag to reorder",
    "凭据排序参数无效。":"Invalid credential order parameters.",
    "只能在同一凭据列表内调整顺序。":"Reorder credentials within the same list.",
    "当前后台不支持凭据排序，请更新软件后重试。":"This backend does not support credential reordering. Update the app and try again.",
    "由提供方管理":"Managed by the provider",
    "名称应为 1 到 80 个字符。":"The name must contain 1 to 80 characters.",
    "期限":"Expiry",
    "上个月":"Previous month",
    "下个月":"Next month",
    "一周":"One week",
    "无期限":"No expiry",
    "设为无期限":"Set no expiry",
    "指定时间":"Set time",
    "确定":"Confirm",
    "每周刷新额度":"Reset budget weekly",
    "调整作用于新请求，已开始的请求可完成。":"Changes apply to new requests. Requests already started may finish.",
    "额度":"Quota",
    "额度换算参考":"Quota cost reference",
    "套餐（月费）":"Plan (monthly price)",
    "1% 周额度对应费用":"Cost per 1% of weekly quota",
    "出口":"Exit",
    "借出":"Lend",
    "借入":"Borrow",
    "生成凭据":"Generate credential",
    "保存凭据":"Save credential",
    "请选择本机出口或借入出口。":"Choose this computer's exit or a borrowed exit.",
    "借入出口未就绪，请重新启用或停用该凭据。":"The borrowed exit is not ready. Enable the credential again or disable it.",
    "共享出口信息不完整，请更新借用方软件后重试。":"The shared exit information is incomplete. Update the borrowing client and try again.",
    "此出口凭据已绑定其他机器，请使用独立凭据。":"This exit credential is bound to another computer. Use a separate credential.",
    "此额度凭据已绑定其他机器，请使用独立凭据。":"This quota credential is bound to another computer. Use a separate credential.",
    "额度凭据需要有效的机器标识，请更新使用方软件。":"Quota credentials require a valid client identity. Update the borrowing app.",
    "出口凭据需要有效的机器标识，请更新使用方软件。":"Exit credentials require a valid client identity. Update the borrowing app.",
    "统计范围":"Statistics scope",
    "连接不可用":"Connection unavailable",
    "已到期":"Expired",
    "已停用":"Disabled",
    "额度已用完":"Budget exhausted",
    "未使用":"Inactive",
    "已启用":"Enabled",
    "最近 14 天":"Last 14 days",
    "每日用量":"Daily usage",
    "全部凭据":"All credentials",
    "本期已用":"This period",
    "本周已用":"This week",
    "累计已用":"All time",
    "总额度":"Total budget",
    "不限":"Unlimited",
    "累计上传":"Total uploaded",
    "累计下载":"Total downloaded",
    "连接次数":"Connections",
    "最近连接":"Last connected",
    "凭据":"Credential",
    "凭据类型":"Credential type",
    "凭据名称":"Credential name",
    "同类型凭据名称已存在，请使用其他名称。":"A credential of this type already has that name. Choose another name.",
    "请输入凭据名称。":"Enter a credential name.",
    "本期 / 额度":"Period / budget",
    "已用 / 额度":"Used / budget",
    "额度使用":"Quota usage",
    "累计用量":"All-time usage",
    "上传 / 下载流量":"Upload / download traffic",
    "本周 / 累计":"Week / all time",
    "上传 / 下载":"Upload / download",
    "操作":"Actions",
    "编辑":"Edit",
    "复制":"Copy",
    "复制会话 ID":"Copy session ID",
    "复制会话名称":"Copy session name",
    "复制失败":"Copy failed",
    "重置":"Reset",
    "删除":"Delete",
    "删除凭据":"Delete credential",
    "确认删除":"Confirm deletion",
    "已删除凭据。":"Credential deleted.",
    "已删除凭据。请重新加载 Codex 配置或重启 ChatGPT 应用。":"Credential deleted. Reload the Codex configuration or restart ChatGPT.",
    "删除后该凭据将失效，其用量记录也会移除，无法撤销。":"The credential will be revoked and its usage records removed. This cannot be undone.",
    "仅移除本机保存的凭据和用量记录，不影响对方的凭据。":"Only the credential and usage records saved on this computer will be removed. The provider's credential stays valid.",
    "此凭据正在使用，删除后将停止借用并恢复原连接，需要重新加载 Codex 配置或重启 ChatGPT 应用。":"This credential is in use. Deleting it stops borrowing and restores the original connection. Reload the Codex configuration or restart ChatGPT.",
    "此凭据正在使用，删除后将使用本机出口。":"This credential is in use. Deleting it switches to this computer’s exit.",
    "凭据不存在。":"Credential not found.",
    "停用":"Disable",
    "启用":"Enable",
    "停用中":"Disabled",
    "启用中":"Enabled",
    "启用凭据":"Enable credential",
    "使用":"Use",
    "暂无凭据":"No credentials yet",
    "每周刷新":"Weekly reset",
    "不刷新":"No reset",
    "周一":"Mon",
    "周二":"Tue",
    "周三":"Wed",
    "周四":"Thu",
    "周五":"Fri",
    "周六":"Sat",
    "周日":"Sun",
    "按提供方本机时间，在所选当天零点刷新。":"Resets at midnight on the selected day in the provider's local time.",
    "请选择周一至周日，或选择不刷新。":"Choose Monday through Sunday, or select No reset.",
    "当前后台不支持选择刷新日期，请更新软件。":"This backend does not support choosing a reset day. Update the app.",
    "每周重置":"Weekly reset",
    "是":"Yes",
    "否":"No",
    "按 API 公开价格估算，含缓存；不代表 ChatGPT 订阅余额。":"Estimated at published API prices, including cache. This is not your ChatGPT subscription balance.",
    "每周一零点刷新；手动重置保留累计统计。":"Weekly reset: Monday at midnight on the provider. Manual resets preserve all-time totals.",
    "用量缺失":"Missing usage",
    "未计价":"Unpriced",
    "出口只统计流量，不读取对话。借入记录显示最近同步值。":"Exits record traffic totals without reading conversations. Borrowed credentials show their last synced values.",
    "当前后台不支持凭据管理，请更新软件。":"Update the application to use credential management.",
    "当前后台不支持删除凭据，请更新软件后重试。":"This backend does not support deleting credentials. Update the app and try again.",
    "借入中":"Borrowing",
    "借出中":"Lending",
    "出口已共享":"Sharing exit",
    "本机网络":"Local network",
    "已切换额度来源。请重新加载 Codex 配置或重启 ChatGPT 应用。":"Quota source changed. Reload the Codex configuration or restart ChatGPT.",
    "已更新，新请求使用当前设置。":"Updated. New requests use these settings.",
    "已复制":"Copied",
    "请填写此项。":"Please fill in this field.",
    "请输入有效值。":"Please enter a valid value.",
    "不能小于 {value}。":"Must be at least {value}.",
    "不能大于 {value}。":"Must be at most {value}.",
    "请输入符合步长要求的值。":"Please enter a value that matches the required step.",
    "请输入整数。":"Please enter a whole number.",
    "输入长度不符合要求。":"The input length does not meet the requirements.",
    "输入格式不正确。":"The input format is invalid.",
    "已复制，仅供一台机器使用":"Copied. For use on one machine only.",
    "复制失败，请点击凭据旁的复制按钮重试。":"Copy failed. Try the copy button next to the credential.",
    "请选择未来的到期时间，或选择无期限。":"Choose a future expiration time or no expiry.",
    "仅显示汇总用量，不保存借用方请求。":"Only aggregate usage is shown; borrower requests are not stored.",
    "达到上限后拒绝新请求，进行中的请求可完成。":"New requests are rejected at the limit; started requests may finish.",
    "0 表示不限。":"0 means unlimited.",
    "Pro $200/月未公布 Token 配额。":"Pro $200/month has no published token allowance.",
    "用量说明":"Usage information",
    "仅使用可信链接，断开后恢复原配置。":"Use trusted links only. Disconnecting restores the original configuration.",
    "只共享本机网络，不共享额度。":"Share this computer’s network without sharing quota.",
    "其他共享出口":"Another shared exit",
    "使用本机额度时需保持主页面接入。":"With local quota, keep the main page connected.",
    "额度共享":"Quota sharing",
    "局域网设备借用本机 Codex 额度的端口":"LAN port for borrowing this PC’s Codex quota",
    "出口共享":"Exit sharing",
    "局域网设备经本机网络访问 Codex 的端口":"LAN port for reaching Codex via this PC",
    "累计值可能不完整。":"Totals may be incomplete.",
    "使用本机出口，额度由提供方扣除。":"Uses this computer’s exit and the provider’s quota.",
    "已开启，可复制链接分享。":"Sharing started. Copy the link to share.",
    "已开启出口共享。":"Exit sharing started.",
    "未找到可用的局域网连接，请检查网络。":"No LAN connection is available. Check your network.",
    "额度端口与出口端口不能相同。":"Quota and exit ports must be different.",
    "额度和出口分别选择，每项最多使用一个来源，可同时供多人使用。":"Choose quota and network exit independently, with one source for each. Both can serve multiple people.",
    "借入的额度不能再次借出；共享出口始终从本机网络直出，不继续转发到其他共享出口。":"Borrowed quota cannot be lent again. Shared exits always use this computer’s physical network, never another shared exit.",
    "共享本机额度":"Share local quota",
    "额度来源":"Quota source",
    "本机额度":"Local quota",
    "借用中":"Borrowing",
    "更换额度来源":"Change quota source",
    "默认使用本机额度。粘贴额度链接可借用他人额度，更换链接会替换当前来源；断开后恢复原配置。":"Local quota is used by default. Paste a quota link to borrow; a new link replaces the current source. Disconnecting restores the original configuration.",
    "额度提供方管理本机授权和共享限额，仅保留汇总用量，不记录或展示借用方的对话、工具内容和会话信息。":"The quota provider manages native authorization and sharing limits, retaining only aggregate usage, without recording or displaying the borrower’s conversations, tool content or chat information.",
    "工具、图片处理、传输压缩、预测保护、超限保护、原生重试和请求记录都留在借用方。生成、压缩和图片请求使用同一额度来源和出口。":"Tools, images, compression, protection, native retries and request records remain on the borrower. Generation, compaction and image requests use the same quota source and exit.",
    "额度提供方不重复压缩、保护或重试。连接失效直接报错，不自动切换账号或出口。":"The quota provider does not repeat compression, protection or retries. Failures return errors without silently changing accounts or exits.",
    "共享本机出口":"Share physical network exit",
    "仅共享本机网络，不共享账号或额度。可以与额度共享分别开启，同时供多人使用。":"Share only this computer’s network, without sharing an account or quota. Enable independently of quota sharing, for multiple people.",
    "开启出口共享":"Start exit sharing",
    "停止出口共享":"Stop exit sharing",
    "更换出口链接":"Replace exit link",
    "复制出口链接":"Copy exit link",
    "出口链接":"Exit link",
    "网络出口":"Network exit",
    "当前后台不支持独立额度与出口共享，请更新软件。":"This backend does not support independent quota and exit sharing. Update the app.",
    "使用本机额度和共享出口时，主页面需保持接入。":"When using local quota through a shared exit, keep the main page connected.",
    "从哪里出网":"Route through",
    "额度提供方的本机出口":"Quota provider’s physical exit",
    "本机出口":"This computer’s physical exit",
    "其他人的共享出口":"Another shared exit",
    "对方的出口链接":"Peer’s exit link",
    "应用出口":"Apply exit",
    "出口只转发上游加密连接，不解密请求、不读取 Token、不保存正文。始终使用本机网络及系统代理，不跟随所选共享出口。":"An exit forwards encrypted upstream connections, without decrypting requests, reading tokens or storing bodies. It always uses its own network and system proxy, never its selected shared exit.",
    "使用本机额度时，前两项都从本机出网。借用额度时，可选提供方、本机或第三方出口；选择本机出口会自动建立回接通道。":"With local quota, the first two choices both use this computer’s network. With borrowed quota, choose the provider, this computer or a third-party exit; a local callback tunnel is created automatically when needed.",
    "额度和出口独立选择。出口失效时直接报错，不悄悄换路；实际上传权限以所选出口的网络策略为准。":"Quota and exit are independent. Exit failures return errors without silently changing routes. Upload permissions depend on the selected exit’s network policy.",
    "额度提供方出口":"Quota provider exit",
    "共享出口":"Shared exit",
    "将通过本机出口回接，额度仍由提供方扣除。":"Requests return through this computer’s exit; the provider still supplies quota.",
    "使用所选机器的本机网络，不继续借用其他出口。":"Uses the selected computer’s physical network without borrowing another exit.",
    "额度来源已更换，后续请求使用新来源。":"Quota source changed for subsequent requests.",
    "出口共享已开启；只共享网络，不共享额度。":"Exit sharing started: network only, without quota.",
    "出口共享已停止。依赖本机回接的选择已切回额度提供方出口。":"Exit sharing stopped. Local callback routes have reverted to the quota provider’s exit.",
    "出口链接已更换。旧链接不能新建通道，已有通道可完成。":"Exit link replaced. The old link cannot create tunnels; existing tunnels may finish.",
    "出口链接已复制。":"Exit link copied.",
    "请复制已选中的出口链接。":"Copy the selected exit link.",
    "出口已更新，新请求使用所选出口。":"Exit updated for subsequent requests.",
    "出口链接无效，请完整复制共享出口链接。":"Invalid exit link. Copy the full shared exit link.",
    "当前安装缺少共享出口依赖，请更新完整安装包。":"A shared-exit dependency is missing. Update the complete app package.",
    "共享出口协议不兼容，请双方更新软件。":"Incompatible exit protocol. Update the app on both computers.",
    "无法连接共享出口，请检查链接、网络和防火墙。":"Could not connect to the exit. Check the link, network and firewall.",
    "共享出口仅支持 Codex 官方 HTTPS 上游。":"Shared exits only support official Codex HTTPS upstreams.",
    "出口端口或时长不在允许范围。":"Exit port or duration is outside the allowed range.",
    "无法开启出口共享，请检查网络或设置中的出口端口。":"Could not start exit sharing. Check the network or exit port in Settings.",
    "请先开启共享出口。":"Start exit sharing first.",
    "请选择本机、额度提供方或其他共享出口。":"Choose this computer, the quota provider or another shared exit.",
    "共享":"Sharing",
    "A · 提供共享连接":"A · Provide a connection",
    "B · 使用共享连接":"B · Use a connection",
    "0 表示不限。达到已回传用量上限后拒绝新请求，进行中的请求可能使累计值超出上限。":"0 means unlimited. New requests are rejected once reported usage reaches the limit; requests already in progress may exceed it.",
    "本次共享用量":"Sharing session usage",
    "本次共享累计 Token":"Tokens used in this sharing session",
    "输入":"Input",
    "输出":"Output",
    "其中已知缓存输入":"Known cached input (included)",
    "上限":"Limit",
    "已有用量":"With usage",
    "未取得用量":"Usage unavailable",
    "累计值可能不完整；缓存包含在输入内。":"Totals may be incomplete; cached tokens are included in input.",
    "含重复上下文；缓存包含在输入内。":"Includes repeated context; cached tokens are included in input.",
    "Pro $200/月未公布固定 Token 配额，此处不能换算订阅余额。":"Pro at $200/month has no published fixed token allowance; these totals cannot determine remaining subscription usage.",
    "官方用量说明":"Official usage information",
    "A 负责上游授权、网络出口和共享限额，只保留本次共享的汇总数字。B 的对话、工具内容和会话信息不进入 A 的请求记录、图表或诊断日志。":"A handles upstream authorization, network access and sharing limits, keeping only session totals. B's conversations, tool content and chat information do not enter A's request records, charts or diagnostic logs.",
    "B 负责工具执行、图片处理、传输压缩、预测保护、超限保护和原生重试；请求记录只保存在 B。正常生成、原生压缩、超限摘要和图片解析请求统一经过 A。":"B handles tools, images, transport compression, predictive protection, overflow protection and native retries, keeping request records locally. Generation, native compaction, overflow summaries and image analysis all go through A.",
    "A 不会再次压缩、改写用量或重试。连接失效时直接报错，不会自动改用 B 的账号。":"A does not compress, rewrite usage or retry again. A failed connection returns an error without falling back to B's account.",
    "共享配置恢复记录无效，请检查 Codex 配置。":"The sharing recovery record is invalid. Check Codex configuration.",
    "局域网共享":"LAN sharing",
    "每台机器只能借出或借入，不能同时进行；借入的连接不能再次共享。":"Each computer can lend or borrow, never both. Borrowed connections cannot be shared again.",
    "生成一个共享链接，让同事使用你的 Codex 连接；无需交出账号密码。":"Create a link so a colleague can use your Codex connection without receiving your account credentials.",
    "共享当前连接":"Share this connection",
    "共享中":"Sharing",
    "已暂停":"Paused",
    "共享 Codex 原生登录连接。授权由 Codex 管理，本软件不保存上游凭据。":"Share a native Codex login connection. Codex manages authorization; this app does not persist upstream credentials.",
    "本机地址":"Local address",
    "端口":"Port",
    "有效时长（小时）":"Valid for (hours)",
    "0 表示不限次数，不代表剩余额度。":"0 means no request limit; this is not a measure of remaining credits.",
    "开启共享":"Start sharing",
    "停止共享":"Stop sharing",
    "更换链接":"Replace link",
    "共享链接":"Sharing link",
    "复制链接":"Copy link",
    "应用退出后共享停止。停止或更换链接会拒绝新请求，已开始的请求可继续完成。":"Sharing stops when the app exits. Stopping or replacing the link rejects new requests; requests already started may finish.",
    "使用共享连接":"Use a shared connection",
    "未连接":"Not connected",
    "使用中":"In use",
    "粘贴同事生成的完整链接。原有连接配置会保留，断开后自动恢复。":"Paste the complete link from your colleague. Your original connection settings are preserved and restored when you disconnect.",
    "对方的共享链接":"Colleague's sharing link",
    "连接":"Connect",
    "断开共享":"Disconnect sharing",
    "请求压缩、请求大小保护和图片处理沿用本机设置。":"Request compression, size protection and image processing follow your local settings.",
    "双方需处于可互通的局域网，提供方需保持软件运行。请求经提供方转发，请只使用可信的共享连接。":"Both computers need a reachable LAN connection, and the owner must keep the app running. Requests pass through the owner; use only trusted connections.",
    "已转发":"Forwarded",
    "进行中":"In progress",
    "到期":"Expires",
    "提供方":"Owner",
    "当前后台不支持共享，请更新软件后使用。":"Update the app to use sharing with this backend.",
    "共享操作失败。":"Sharing action failed.",
    "当前后台不支持共享用量与隐私隔离，请更新软件。":"Update the app backend to use sharing accounting and privacy isolation.",
    "共享已开启。将链接发给同事即可连接。":"Sharing started. Send the link to your colleague to connect.",
    "共享已停止，旧链接已失效。":"Sharing stopped. The previous link is no longer valid.",
    "已更换链接，旧链接已失效。":"Link replaced. The previous link is no longer valid.",
    "已连接。请重新加载 Codex 配置并新建会话；如未生效，请重启 ChatGPT 应用。":"Connected. Reload Codex configuration and start a new chat; restart the ChatGPT app if needed.",
    "已恢复原连接配置。请重新加载 Codex 配置或重启 ChatGPT 应用。":"Original connection settings restored. Reload Codex configuration or restart the ChatGPT app.",
    "共享链接已复制。":"Sharing link copied.",
    "请复制已选中的共享链接。":"Copy the selected sharing link.",
    "请选择本机的局域网 IPv4 地址。":"Select a local LAN IPv4 address.",
    "共享链接无效，请完整复制提供方生成的链接。":"Invalid link. Copy the complete link generated by the owner.",
    "共享方证书不匹配，请重新获取共享链接。":"The owner's certificate does not match. Get a new sharing link.",
    "当前安装缺少共享依赖，请更新完整安装包。":"A sharing dependency is missing. Update using the complete app package.",
    "当前连接不是 Codex 原生登录出口，暂不支持共享此连接。":"This connection is not a native Codex login endpoint and cannot be shared yet.",
    "当前 profile 的连接与全局连接不同，暂不支持共享此连接。":"The active profile uses a different connection from the global configuration and cannot be shared yet.",
    "请先断开或停止当前共享连接。":"Disconnect or stop the current sharing connection first.",
    "本机已有实例正在借出或借入连接，请先停止共享或断开借入。":"Another instance on this computer is lending or borrowing a connection. Stop sharing or disconnect it first.",
    "无法开启共享，请检查网络、Codex 登录状态或设置中的额度端口。":"Could not start sharing. Check the network, Codex login, or quota port in Settings.",
    "共享已停止、到期或链接已撤销。":"Sharing has stopped, expired, or the link has been revoked.",
    "Codex 登录已变更，请重新开启共享。":"The Codex login has changed. Start sharing again.",
    "请先开启共享。":"Start sharing first.",
    "共享协议不兼容，请双方更新软件。":"Incompatible sharing protocol. Update the app on both computers.",
    "无法连接共享，请检查链接是否有效、双方网络及提供方防火墙。":"Could not connect. Check the link, network connectivity and the owner's firewall.",
    "共享连接已断开，请重新连接。":"The shared connection is disconnected. Connect again.",
    "共享已停止。":"Sharing has stopped.",
    "上次共享配置未能恢复，请检查 Codex 配置。":"The previous sharing configuration could not be restored. Check Codex configuration.",
    "上次共享已结束，已恢复原连接配置。请重新加载 Codex 配置或重启 ChatGPT 应用。":"The previous sharing session ended and the original connection was restored. Reload Codex configuration or restart the ChatGPT app.",
    "共享 provider 名称已被占用，请先检查 Codex 配置。":"The sharing provider name is already in use. Check Codex configuration first.",
    "共享 provider 已被修改，请断开后重新连接。":"The sharing provider was modified. Disconnect and connect again.",
    "Codex 配置已发生变化，请重试。":"Codex configuration changed. Try again.",
    "未找到 Codex 本机程序，请先安装或更新 Codex。":"Native Codex executable not found. Install or update Codex first.",
    "Codex 本机授权接口已关闭，请重新开启共享。":"The local Codex authorization interface closed. Start sharing again.",
    "当前 Codex 未提供所需的本机授权接口，请更新 Codex。":"This Codex version does not provide the required local authorization interface. Update Codex.",
    "Codex 当前没有可共享的本机授权，请先在 Codex 登录。":"No shareable native authorization is available. Sign in to Codex first.",
    "Codex 返回的授权无效。":"Codex returned invalid authorization.",
    "Codex 返回的授权不包含有效的账号标识。":"Codex authorization does not contain a valid account identifier.",
    "Codex 授权已过期，请在 Codex 重新登录。":"Codex authorization expired. Sign in to Codex again.",
    "无法读取 Codex 本机授权，请确认 Codex 可正常登录后重试。":"Could not read native Codex authorization. Check that you can sign in to Codex and try again.",
    "接入时自动检查并补齐本机代理例外。":"Connecting checks and repairs proxy exclusions for local addresses.",
    "本机代理例外":"Proxy exclusions for local addresses",
    "已修复本机代理例外。":"Proxy exclusions for local addresses have been repaired.",
    "操作已完成":"Completed",
    "关闭提示":"Dismiss notification",
    "无法检查或修复本机代理例外，未完成接入。请查看网络诊断日志。":"Could not check or repair proxy exclusions for local addresses. Connection was not completed. See the network diagnostics log.",
    "超限摘要前估算值":"Estimate before overflow summarization",
    "输入 Token（估算）":"Input tokens (estimated)",
    "上游实际输入 Token":"Actual upstream input tokens",
    "已接入":"Connected",
    "未接入":"Disconnected",
    "不支持的 provider 配置类型":"Unsupported provider configuration type",
    "上游地址须为不含密码、查询参数的 HTTP/HTTPS 地址":"The upstream must be an HTTP/HTTPS URL without a password or query parameters",
    "非本机的上游必须使用 HTTPS":"Remote upstreams must use HTTPS",
    "未接管 {provider}（{file}）：{reason}。":"Not routed: {provider} ({file}): {reason}.",
    "另有 {count} 项配置未接管。":"{count} more configurations were not routed.",
    "请同时提供上下文窗口和自动压缩阈值；null 表示模型默认":"Provide both the context window and compaction threshold; null uses the default",
    "上下文窗口超过当前模型支持的上限":"The context window exceeds the current model's limit",
    "自动压缩阈值不能大于有效上下文窗口":"The compaction threshold cannot exceed the effective context window",
    "已经接入采集器；如需更换先恢复原出口":"Already connected to the inspector; restore the original endpoint before switching",
    "已有同名 provider，未覆盖":"A provider with this name already exists and was not overwritten",
    "上游不能指向采集器自身":"The upstream cannot point to the inspector itself",
    "当前配置不是本采集器接入的状态，未修改":"This configuration is not connected through this inspector and was not changed",
    "接入块已被改动，请使用备份手动核对":"The connection block has changed; compare it with the backup",
    "现有 codex_packet_inspector 与所选 provider 的上游或认证不同，未覆盖已有会话的连接配置。":"The existing codex_packet_inspector uses a different upstream or authentication. Existing session connections were not overwritten.",
    "后台服务未能启动，请查看数据目录中的 startup-error.txt。":"The service could not start. See startup-error.txt in the data folder.",
    "桌面窗口当前支持 Windows。其他平台可使用 --background 启动服务。":"The desktop window currently supports Windows. On other platforms, use --background to start the service.",
    "无法创建桌面窗口标识。":"Unable to create the desktop window identifier.",
    "桌面验证只允许使用隔离的数据目录。":"Desktop checks require an isolated data folder.",
    "测试前端只允许用于隔离的开发版桌面验证。":"The test frontend is only available for isolated development desktop checks.",
    "此端口被其他程序占用，请先释放端口。":"This port is in use by another program. Free it before continuing.",
    "此端口正在使用另一个数据目录。":"This port is using a different data folder.",
    "此端口正在使用另一份 Codex 配置。":"This port is using a different Codex configuration.",
    "无法读取当前中转版本。":"Unable to read the current relay version.",
    "无法读取中转配置目录。":"Unable to read the relay configuration folder.",
    "入口端口配置暂不可用。":"Entry port settings are temporarily unavailable.",
    "版本更新功能暂不可用。":"Updates are temporarily unavailable.",
    "入口端口配置格式无效。":"Invalid entry port configuration format.",
    "入口端口配置无效，请重新保存。":"Invalid entry port configuration. Save it again.",
    "开发版前端目录不可用，请在当前项目中重新构建开发版 EXE。":"The development UI folder is unavailable. Rebuild the development EXE from the current project.",
    "EXE 构建配置无效或开发目录不可用，请重新构建。":"The EXE build profile is invalid or the development folder is unavailable. Rebuild the EXE.",
    "桌面运行模式记录无效，未切换运行模式。":"The desktop mode record is invalid. The mode was not changed.",
    "图片工具配置属于另一个 Codex 配置文件。":"The image tool belongs to a different Codex configuration file.",
    "原生图片工具配置已被修改，未覆盖用户配置。":"The native image tool settings have changed. Your configuration was not overwritten.",
    "Codex CLI 不接受独立识图配置，请检查 CLI 版本；原设置已恢复。":"Codex CLI rejected the separate image profile. Check the CLI version; the original settings were restored.",
    "现有独立图片工具已被禁用，请先恢复该工具。":"The existing separate image tool is disabled. Restore it first.",
    "未找到 Codex CLI，无法安装独立图片工具。请先安装或打开 Codex 桌面版，或安装 Codex CLI 后重试。":"Codex CLI was not found. Install or open Codex desktop, or install Codex CLI, then retry installing the image tool.",
    "独立图片工具注册已被修改，未覆盖用户配置。":"The separate image tool registration has changed. Your configuration was not overwritten.",
    "未找到 Codex CLI，无法更新独立图片工具。请先安装或打开 Codex 桌面版后重试。":"Codex CLI was not found. Install or open Codex desktop, then retry updating the image tool.",
    "独立图片工具配置已被修改，未覆盖用户配置。":"The separate image tool settings have changed. Your configuration was not overwritten.",
    "无法验证 Codex CLI 的独立识图配置，原设置已恢复。":"Unable to verify the Codex CLI image profile. The original settings were restored.",
    "图片工具迁移期间配置被修改，未覆盖用户更改。":"The configuration changed during image tool migration. Your changes were not overwritten.",
    "图片工具配置已被修改，请先检查 Codex 配置。":"The image tool configuration has changed. Check the Codex configuration first.",
    "配置发生并发修改；备份已保留，请检查后恢复。":"The configuration was modified concurrently. A backup was kept; review it before restoring.",
    "识图 profile 发生并发修改；备份已保留，请检查后恢复。":"The image profile was modified concurrently. A backup was kept; review it before restoring.",
    "图片保存路径必须是绝对文件夹路径。":"The image folder must use an absolute path.",
    "无法访问图片保存路径，请检查文件夹路径。":"The image folder cannot be accessed. Check its path.",
    "图片保存路径必须是可写的文件夹。":"The image folder must be writable.",
    "数据目录路径过长，请缩短后重试。":"The data folder path is too long. Shorten it and try again.",
    "数据目录最多 {limit} 个 UTF-8 字节，请缩短路径。":"Use at most {limit} UTF-8 bytes for the data folder path.",
    "未找到 PowerShell，无法安装独立图片工具。":"PowerShell was not found. The image tool could not be installed.",
    "独立图片工具目录不能是链接。":"The image tool folder cannot be a link.",
    "图片工具安装记录不匹配，未修改。":"The image tool installation record does not match. No changes were made.",
    "图片工具文件已存在且不属于本程序，未覆盖。":"The image tool file already exists and belongs to another program. It was not overwritten.",
    "独立图片工具文件已被修改，未覆盖或删除。":"The image tool file has changed. It was not overwritten or deleted.",
    "安装功能请使用正式 EXE 和默认数据目录。源码运行无需安装。":"Installation requires the release EXE and default data folder. Source runs do not need installation.",
    "provider 上游地址必须是字符串":"The provider upstream URL must be a string",
    "provider 路由缺少原上游记录，请从备份恢复":"The provider route has no original upstream record. Restore it from a backup",
    "Codex 配置在扫描期间发生变化，请重新检测":"The Codex configuration changed during scanning. Scan again",
    "provider 上游不能指向采集器自身":"The provider upstream cannot point to the inspector itself",
    "记录或字段不存在":"The record or field does not exist",
    "仅支持接入和断开；接入后由本软件管理 zstd 压缩。":"Only connected and disconnected modes are supported. This app manages zstd compression when connected.",
    "请求大小保护开关值冲突":"Conflicting request size protection settings",
    "图片解析设置冲突":"Conflicting image analysis settings",
    "存储上限设置冲突":"Conflicting storage limit settings",
    "开机启动功能请使用已安装的 Windows EXE。":"Login startup requires an installed Windows EXE.",
    "分页位置已过期，请刷新请求列表":"The page position has expired. Refresh the request list",
    "目录必须是文本路径":"The folder path must be text",
    "版本号格式无效。":"Invalid version number format.",
    "更新下载跳转到了不受支持的地址。":"The update download redirected to an unsupported address.",
    "仓库格式应为 owner/repository。":"Use owner/repository for the repository.",
    "自动升级设置必须为布尔值。":"The automatic update setting must be a boolean.",
    "无效的 GitHub API 地址。":"Invalid GitHub API URL.",
    "版本信息过大。":"The release metadata is too large.",
    "更新源返回了非正式版本。":"The update source returned a prerelease.",
    "请先检查更新。":"Check for updates first.",
    "当前版本无需升级，请重新检查。":"No upgrade is needed for this version. Check for updates again.",
    "更新文件名无效。":"Invalid update filename.",
    "无效的更新操作。":"Invalid update action.",
    "新版缺少带 SHA-256 校验的正式版 EXE。":"The new release has no release EXE with a SHA-256 checksum.",
    "正式版文件信息无效。":"Invalid release file metadata.",
    "仓库尚无正式版本，或私有仓库需要先登录 GitHub CLI。":"The repository has no public release, or this private repository requires signing in with GitHub CLI.",
    "正式版文件 SHA-256 校验失败。":"The release file failed SHA-256 verification.",
    "正式版文件大小与版本信息不符。":"The release file size does not match its metadata.",
    "新版中转健康检查超时，原服务保持运行。":"The new relay health check timed out. The original service is still running.",
    "入口服务健康检查超时。":"The entry service health check timed out.",
    "无法确认旧程序状态，升级未中断现有中转。":"Unable to confirm the old program's state. The upgrade left the existing relay running.",
    "旧版优化器窗口未退出，请关闭窗口后再升级。中转仍在运行。":"The old optimizer window is still open. Close it before upgrading. The relay is still running.",
    "无法确认桌面窗口状态，未切换服务。":"Unable to confirm the desktop window state. The service was not switched.",
    "升级包的入口协议不兼容。":"The update uses an incompatible entry protocol.",
    "升级包的入口模式不兼容。":"The update uses an incompatible entry mode.",
    "入口端口无效。":"Invalid entry port.",
    "已暂存的新版程序校验失败。":"The staged update failed verification.",
    "此端口未使用当前配置，未执行升级。":"This port is using a different configuration. No upgrade was performed.",
    "已安装更新的版本，未执行降级。":"A newer version is already installed. No downgrade was performed.",
    "升级暂存目录无效。":"Invalid update staging folder.",
    "旧后台恢复超时，已保留当前中转。":"Restoring the old backend timed out. The current relay was kept.",
    "接入配置验证失败。":"Connection configuration verification failed.",
    "升级包校验失败。":"Update verification failed.",
    "端口属于其他服务或配置，未修改它。":"The port belongs to another service or configuration. It was not changed.",
    "旧版不支持安全排空，请先手动关闭旧中转再运行升级程序。":"The old version cannot drain requests safely. Close the old relay manually before upgrading.",
    "入口协议不兼容，未修改正在运行的服务。":"The entry protocol is incompatible. The running service was not changed.",
    "旧服务仍有请求，已取消本次升级。现有中转继续运行。":"The old service still has active requests. The upgrade was cancelled and the existing relay is still running.",
    "旧监听端口未释放，取消替换。":"The old listening port was not released. Replacement was cancelled.",
    "现有服务暂不可用，未替换入口。":"The existing service is temporarily unavailable. The entry was not replaced.",
    "新版中转未能启动，原服务保持运行。":"The new relay could not start. The original service is still running.",
    "托盘交接状态待确认，已保留当前中转。":"The tray handoff is unconfirmed. The current relay was kept.",
    "旧后台未能恢复，已保留当前中转。":"The old backend could not be restored. The current relay was kept.",
    "旧服务尚未退出，取消替换。":"The old service has not exited. Replacement was cancelled.",
    "切换后验证失败。":"Verification failed after switching.",
    "新版入口仍在运行，未覆盖它的程序或配置，请查看升级结果。":"The new entry is still running. Its program and configuration were not overwritten. Check the upgrade result.",
    "安装入口操作失败：":"Installation entry operation failed: ",
    "本地端口已被占用或程序无法启动: ":"The local port is in use or the program could not start: ",
    "设置超出有效范围: ":"Settings are out of range: ",
    "目录无法写入：":"The folder is not writable: ",
    "托盘入口启动失败：":"The tray could not start: ",
    "检查或升级失败：":"Update check or upgrade failed: ",
    "无法读取入口端口配置：":"Unable to read the entry port configuration: ",
    "存储位置":"Storage location",
    "数据目录":"Data folder",
    "数据目录须为 Linux 绝对路径。":"Enter an absolute Linux path starting with /.",
    "数据目录须为 Linux 绝对路径或以 ~/ 开头。":"Enter an absolute Linux path or start with ~/.",
    "打开数据目录":"Open data folder",
    "数据目录不能与独立目录同时设置。":"The data folder cannot be set together with separate folders.",
    "日志目录":"Log folder",
    "缓存目录":"Cache folder",
    "打开":"Open",
    "打开日志目录":"Open log folder",
    "打开缓存目录":"Open cache folder",
    "打开图片目录":"Open image folder",
    "请选择需要打开的目录。":"Choose a folder to open.",
    "目录不存在。":"Folder does not exist.",
    "当前系统不支持打开目录。":"Opening folders is unavailable on this system.",
    "无法打开目录，请检查路径和权限。":"Unable to open the folder. Check the path and permissions.",
    "打开路径":"Open folder",
    "在文件夹中显示":"Show in folder",
    "更新桌面程序后可在文件夹中选中图片。":"Update the desktop app to select the image in its folder.",
    "查看图片":"View image",
    "快速预览":"Quick preview",
    "关闭图片预览":"Close image preview",
    "图片预览区":"Image preview area",
    "滚轮或加减键缩放，按住左键拖动或用方向键移动，双击或按 0 恢复适应窗口。":"Scroll or press plus or minus to zoom. Drag or use the arrow keys to pan. Double-click or press 0 to fit the image.",
    "正在加载图片…":"Loading image…",
    "无法预览图片，请检查文件是否仍可访问。":"Unable to preview this image. Check that the file is still accessible.",
    "更新应用后可快速预览远端图片。":"Update the app to preview remote images.",
    "请选择有效的本地图片路径。":"Select a valid local image path.",
    "图片不存在。":"The image does not exist.",
    "当前系统不支持查看图片。":"Opening images is unavailable on this system.",
    "无法打开图片，请检查路径和默认图片查看器。":"Unable to open the image. Check the path and default image viewer.",
    "当前系统不支持在文件夹中显示图片。":"Showing images in folders is unavailable on this system.",
    "无法在文件夹中显示图片，请检查路径和权限。":"Unable to show the image in its folder. Check the path and permissions.",
    "请填写绝对目录路径":"Enter an absolute folder path.",
    "所选路径不是目录":"The selected path is not a folder.",
    "目录已保存，重启本软件后生效，原目录数据保留":"Folders saved. Restart this app to apply; existing data stays in its original folder",
    "托盘菜单":"Tray menu",
    "重启服务":"Restart service",
    "正在读取状态…":"Reading status…",
    "接入状态未知":"Connection unknown",
    "中转正常":"Relay running",
    "中转切换中":"Relay switching",
    "状态暂不可用":"Status unavailable",
    "记录请求":"Requests",
    "条":"requests",
    "个会话":"sessions",
    "记录时间范围":"Record time range",
    "触发保护":"Protection triggers",
    "保护次数":"Protection triggers",
    "平均上下文":"Average context",
    "个":"requests",
    "次":"times",
    "打开主窗口":"Open main window",
    "无法完成操作，请稍后重试。":"Unable to complete the action. Please try again.",
    "托盘窗口需要更新，请升级并重新打开本软件。":"The tray window needs updating. Upgrade and reopen this application.",
    "窗口操作":"Window controls",
    "开发版":"Dev",
    "最小化":"Minimize",
    "最大化":"Maximize",
    "还原":"Restore",
    "关闭":"Close",
    "断开":"Disconnected",
    "正在检查…":"Checking…",
    "正在升级…":"Upgrading…",
    "配置无需更改，无需重启。":"No configuration changes or restart are needed.",
    "暂不接入":"Not now",
    "确认接入":"Confirm connection",
    "切换并接入":"Switch and connect",
    "当前服务配置不支持接入。将备份配置，把本机默认服务切换到 OpenAI，使用本机 ChatGPT 账号。断开时恢复原选择。":"The current provider is incompatible. The app will back up your configuration and switch the default provider on this device to OpenAI using your local ChatGPT account. Disconnecting restores your previous selection.",
    "当前服务配置不支持接入。将备份配置，把本机默认服务切换到 OpenAI API，使用本机 API 凭据计费。断开时恢复原选择。":"The current provider is incompatible. The app will back up your configuration and switch the default provider on this device to the OpenAI API. Usage will be billed to your local API credentials. Disconnecting restores your previous selection.",
    "Codex 配置或登录方式已变更，请重新确认接入。":"The Codex configuration or sign-in method changed. Confirm the connection again.",
    "上游地址不可用，请检查 Codex 配置后重新接入。":"The upstream address is unavailable. Check the Codex configuration and reconnect.",
    "无法读取接入配置，请检查 Codex 配置和恢复记录后重试。":"Cannot read the connection settings. Check the Codex configuration and recovery records, then try again.",
    "无法解析 Codex 配置，请检查 config.toml 的格式和 UTF-8 编码后重试。":"Cannot parse the Codex configuration. Check the syntax and UTF-8 encoding of config.toml, then try again.",
    "当前尚未接入 Codex。是否接入并启用请求中转？":"Codex is not connected. Connect and route requests through the relay?",
    "接入会备份并更新 Codex 配置，完成后需重启 ChatGPT App。":"Connecting backs up and updates the Codex configuration. Restart the ChatGPT App afterward.",
    "语言设置未保存，请重试。":"The language setting was not saved. Please try again.",
    "退出程序":"Exit application",
    "直接退出":"Exit directly",
    "切换并退出":"Disconnect and exit",
    "当前仍处于接入状态。退出后中转服务将停止，Codex 将无法通过当前出口发送请求。":"The relay is still connected. Exiting will stop the relay, and Codex will be unable to send requests through the current endpoint.",
    "建议选择“切换并退出”，恢复原出口后重启 ChatGPT App。直接退出会保留接入配置，下次使用前需重新打开本程序。":"Choose Disconnect and exit to restore the original endpoint, then restart the ChatGPT App. Exiting directly keeps the relay configuration; reopen this application before using Codex again.",
    "无法确认当前接入状态。退出后中转服务将停止，仍使用此出口的 Codex 将无法发送请求。":"The connection status is unknown. Exiting will stop the relay, and Codex sessions using this endpoint will be unable to send requests.",
    "当前为“断开”状态，退出将停止中转服务。":"The relay is not connected. Exiting will stop the relay service.",
    "如刚切换为“断开”，请重启 ChatGPT App 使原出口生效。":"If you have just disconnected, restart the ChatGPT App to use the original endpoint.",
    "无法自动恢复原出口，请检查接入配置。":"The original endpoint cannot be restored automatically. Check the connection configuration.",
    "退出未完成，请稍后重试。":"Exit was not completed. Please try again later.",
    "接入状态已变化，请确认后再退出。":"The connection status has changed. Please confirm before exiting.",
    "退出请求已失效，请重新从托盘退出。":"The exit request has expired. Choose Exit application from the tray again.",
    "正在处理退出请求，请稍候。":"The exit request is being processed. Please wait.",
    "无效的退出操作。":"Invalid exit action.",
    "操作未完成，中转服务继续运行。请稍后重试。":"The operation was not completed. The relay is still running. Please try again later.",
    "仍有请求正在转发，中转服务继续运行。请在请求完成后重试。":"Requests are still being forwarded. The relay will keep running. Try again after they finish.",
    "无法确认接入状态，中转服务继续运行。请检查配置后重试。":"The connection status could not be verified. The relay will keep running. Check the configuration and try again.",
    "无法恢复原出口，中转服务继续运行。请检查配置后重试。":"The original endpoint could not be restored. The relay will keep running. Check the configuration and try again.",
    "尚未切换为不接入，中转服务继续运行。请重试。":"The relay has not been disconnected. The service will keep running. Please try again.",
    "退出未完成，请检查中转服务后重试。":"Exit was not completed. Check the relay service and try again.",
    "接入与传输模式":"Connection and transport mode",
    "取消接入":"Disconnect",
    "保持接入":"Keep connected",
    "确认断开":"Disconnect",
    "确认取消接入":"Confirm disconnect",
    "正在取消接入…":"Disconnecting…",
    "切换为「断开」并恢复原出口？":"Switch to Disconnected and restore the original endpoint?",
    "已切换为断开。重启 ChatGPT App 生效。":"Disconnected. Restart the ChatGPT App to apply.",
    "可在设置中开启请求大小保护":"Enable request size protection in Settings",
    "可在设置中开启请求保护":"Enable request protection in Settings",
    "可在设置中开启自动重试":"Enable automatic retries in Settings",
    "输入后自动定位；支持关键词或 / 开头的 JSON 路径":"Navigate as you type by keyword or a JSON path starting with /",
    "压缩方式":"Compression method",
    "请求压缩":"Request compression",
    "zstd · {level} 级":"zstd · Level {level}",
    "图片压缩":"Image compression",
    "接入":"Connected",
    "Codex 接入与原生压缩":"Codex connection and native compression",
    "由本软件管理 zstd 压缩，保留完整内容。":"This app manages lossless zstd compression.",
    "直连原上游，由 Codex 管理原生压缩。":"Connect directly to the original upstream; Codex manages native compression.",
    "断开后，本软件将停止转发、记录和优化本机的 Codex 请求。":"Once disconnected, this app will stop forwarding, logging, and optimizing Codex requests from this computer.",
    "已断开并开启 Codex 原生压缩。重启 ChatGPT App 生效。":"Disconnected and enabled native Codex compression. Restart ChatGPT App to apply.",
    "接入后关闭原生压缩，由本软件管理 zstd。配置变更后需重启 ChatGPT App。":"Connecting disables native compression and lets this app manage zstd. Restart ChatGPT App after configuration changes.",
    "图片处理和传输压缩前":"Before image processing and transport compression",
    "传输压缩后，超限摘要前":"After transport compression, before overflow summarization",
    "原始请求大小未记录":"Original request size not recorded",
    "转发请求大小未记录":"Forwarded request size not recorded",
    "原始请求：":"Original request: ",
    "转发请求：":"Forwarded request: ",
    "不压缩":"No compression",
    "图片大小":"Image size",
    "压缩比例":"Compression ratio",
    "生成摘要 ":"Summaries generated: ",
    "\n已触发请求保护：":"\nRequest protection triggered: ",
    "大小上限":"Size limit",
    "记录与存储":"Records and storage",
    "WSL / 远程 Linux":"WSL / Remote Linux",
    "设备管理":"Devices",
    "自动检测":"Detect",
    "手动新增":"Add manually",
    "服务器类型":"Server type",
    "服务器地址或发行版名称":"Server address or distribution name",
    "发行版名称":"Distribution name",
    "SSH 别名或 用户@主机:端口":"SSH alias or user@host:port",
    "添加":"Add",
    "检测中…":"Detecting…",
    "检查中…":"Checking…",
    "已新增 {count} 台":"Added {count}",
    "服务器已在列表中":"Server already listed",
    "未发现新服务器":"No new servers found",
    "移除 {name}":"Remove {name}",
    "请输入 SSH 别名或 [用户@]主机[:端口]。":"Enter an SSH alias or [user@]host[:port].",
    "请输入 WSL 发行版名称。":"Enter the WSL distribution name.",
    "最多可配置 8 个 WSL 发行版。":"You can add up to 8 WSL distributions.",
    "最多可配置 64 台 SSH 服务器。":"You can add up to 64 SSH servers.",
    "服务器名称无效。":"Invalid server name.",
    "服务器列表无效。":"Invalid server list.",
    "无法读取 WSL 发行版列表。":"Could not read the list of WSL distributions.",
    "无法读取该 WSL 用户的 Codex 配置。":"Could not read the Codex configuration for this WSL user.",
    "记录设置":"Record settings",
    "保存记录设置":"Save record settings",
    "字段构成":"Field breakdown",
    "input 构成":"input breakdown",
    "暂无可比较的条目。":"No entries available for comparison.",
    " 条":" requests",
    "变化值":"Size change",
    "条目":"Item",
    "条目大小":"Item size",
    "变化":"Change",
    "新增":"Added",
    "移除":"Removed",
    "增大":"Larger",
    "缩小":"Smaller",
    "内容改变":"Content changed",
    "没有发生变化。":"No changes.",
    "正在读取输入 Token…":"Reading input tokens…",
    "压缩前":"Before",
    "压缩后":"After",
    "原始请求":"Original request",
    "转发请求":"Forwarded request",
    "压缩前的原始请求正文大小":"Original request body size before compression",
    "压缩详情":"Compression details",
    "已提示原生压缩":"Native compaction prompted",
    "原始大小未记录":"Original size not recorded",
    "压缩前：":"Before compression: ",
    " · 实际上传：":" · Actual upload: ",
    "原始请求大小":"Original request size",
    "网关请求大小":"Gateway request size",
    "zstd 压缩后的请求正文":"Request body after zstd compression",
    "实际上传的请求正文":"Request body sent upstream",
    "压缩前的请求正文":"Request body before compression",
    "正文大小":"Body sizes",
    "传输压缩后（摘要前）":"After transport encoding, before summarization",
    "实际上传正文":"Actual uploaded body",
    "最终上传编码":"Final upload encoding",
    "传输压缩减小":"Transport compression reduction",
    "大小预测":"Size prediction",
    "超限压缩":"Over-limit compaction",
    "已触发":"Triggered",
    "等待响应":"Waiting for response",
    "未完成":"Incomplete",
    "已满足":"Already at threshold",
    "已达到保护条件；需要完整响应中的有效 Token 用量才能完成改写。":"The protection condition was met; valid token usage in a completed response is required to finish the rewrite.",
    "自动重试":"Automatic retries",
    "容量重试":"Capacity retry",
    "已向 Codex 发送重试提示":"Retry advice sent to Codex",
    "等待时间":"Wait time",
    "秒":"s",
    "已重试 {count} 次 · 结果未记录":"Retried {count} times · outcome not recorded",
    "暂无重试日志":"No retry log",
    "容量不足":"Model at capacity",
    "已取消":"Cancelled",
    "连接异常":"Connection error",
    "上游报错":"Upstream error",
    "HTTP 错误":"HTTP error",
    "最终结果未确认":"Final outcome unconfirmed",
    "缺少结束记录":"No final record",
    "等待重试":"Waiting to retry",
    "请求进行中":"Request in progress",
    "请求时未开启重试":"Retries were disabled for this request",
    "原生压缩请求不参与容量重试":"Native compaction requests are not retried for capacity errors",
    "达到重试次数上限":"Retry limit reached",
    "重试剩余时间不足":"Insufficient time remaining for another retry",
    "重试期间开关已关闭":"Retries disabled during an attempt",
    "重试前开关已关闭":"Retries were disabled before retrying",
    "等待期间开关已关闭":"Retries were disabled while waiting",
    "已开始转发输出":"Output forwarding has started",
    "响应已包含输出":"Response already contains output",
    "客户端已断开":"Client disconnected",
    "请求过程异常":"Request failed with an exception",
    "响应带传输编码，无法识别结果":"Response encoding prevents outcome detection",
    "响应格式不在识别范围":"Unsupported response format",
    "HTTP 状态不在重试范围":"HTTP status is not eligible for retry",
    "无法识别响应格式":"Unrecognized response format",
    "检测前缀中未收到结束事件":"No terminal event in the inspected prefix",
    "检测前缀中未识别到容量错误":"No capacity error in the inspected prefix",
    "响应事件格式异常":"Malformed response event",
    "响应 JSON 格式异常":"Malformed response JSON",
    "响应末尾事件不完整":"Incomplete final response event",
    "重试检测前缀达到大小上限":"Retry inspection prefix reached its size limit",
    "响应事件超过观察上限":"Response event exceeds the observation limit",
    "响应正文超过观察上限":"Response body exceeds the observation limit",
    "响应观察异常":"Response observation failed",
    "未记录到请求结束":"Request completion was not recorded",
    "已重试 {count} 次 · {result}":"Retried {count} times · {result}",
    "未重试 · {result}":"No retries · {result}",
    "已开启 · 最多 {count} 次":"Enabled · up to {count} retries",
    "未开启":"Disabled",
    "请求时重试设置":"Retry setting at request time",
    "重试结束原因":"Why retrying stopped",
    "重试日志":"Retry log",
    "下载日志":"Download log",
    "保存失败，详见服务状态":"Save failed; check service status",
    "日志已清理":"Log was removed by retention cleanup",
    "日志暂不可用":"Log is temporarily unavailable",
    "自动重试：{count} 次":"Automatic retries: {count}",
    "已触发 · {count} 次":"Triggered · retries: {count}",
    "未触发":"Not triggered",
    "暂无记录":"Not recorded",
    "处理失败":"Failed",
    "Codex 原生 compact 请求":"Native Codex compaction request",
    "中转生成摘要":"Relay summaries generated",
    "中转复用摘要":"Relay summary reused",
    "摘要覆盖历史条目":"History items covered by summary",
    "摘要处理耗时":"Summarization time",
    "触发时的上传正文":"Upload size at trigger",
    "上游原始输入 Token":"Actual upstream input tokens",
    "向 Codex 报告的输入 Token":"Input tokens reported to Codex",
    "大小保护":"Request size protection",
    "通过大小预测、超限压缩等机制控制请求大小":"Predicts request size and compresses requests over the limit",
    "按大小保护上限动态调整对话 zstd 压缩策略":"Adjusts zstd compression for conversations based on the size protection limit",
    "按大小保护上限动态调整图片 zstd 压缩策略":"Adjusts zstd compression for images based on the size protection limit",
    "手动选择 zstd 压缩等级":"Manually select a zstd compression level",
    "手动选择 zstd 压缩等级。开启大小保护后可切换为自动":"Manually select a zstd compression level. Enable size protection to switch to Auto.",
    "请先开启请求大小保护":"Enable request size protection first",
    "请求保护":"Request protection",
    "上下文占用":"Context usage",
    "处理前大小":"Size before",
    "处理后大小":"Size after",
    "解图优化":"Image analysis optimization",
    "原始分辨率":"Original resolution",
    "处理后分辨率":"Processed resolution",
    "可在设置中开启解图优化":"Enable image analysis optimization in Settings",
    "请求大小上限（KB）":"Request size limit (KB)",
    "保存保护设置":"Save protection settings",
    "输入 Token":"Input tokens",
    "本次请求的真实输入 Token":"Actual input tokens for this request",
    "等待输入 Token 记录":"Waiting for input token usage",
    " 界面显示上游原始用量；向 Codex 报告的输入 Token：":" Actual upstream usage is displayed. Input tokens reported to Codex: ",
    "设置已保存。":"Settings saved.",
    "恢复":"Restore",
    "保存":"Save",
    "取消":"Cancel",
    "有未保存的修改":"Unsaved changes",
    "正在保存设置…":"Saving settings…",
    "保存中":"Saving",
    "保存进度":"Save progress",
    "处理中":"Working",
    "已保存":"Saved",
    "失败":"Failed",
    "图片与运行设置":"Image and runtime settings",
    "开机启动与运行设置":"Startup and runtime settings",
    "保存失败：":"Could not save: ",
    "部分设置已保存，剩余修改未保存：":"Some settings were saved; remaining changes were not saved: ",
    "设置已保存，重启 ChatGPT App 生效。":"Settings saved. Restart the ChatGPT App to apply.",
    "待重启ChatGPT生效设置":"These settings take effect after restarting ChatGPT",
    "重启 ChatGPT 并重新连接 WSL 后生效":"Restart ChatGPT and reconnect WSL to apply",
    "设置已保存。以下配置仍需重启 ChatGPT App 后生效：":"Settings saved. Restart the ChatGPT App to apply these settings:",
    "我知道了":"Got it",
    "图片处理":"Image handling",
    "由独立会话解析图片，使用请求大小保护时建议开启":"Analyze images in a separate session. Recommended with request size protection",
    "保存后恢复原生图片解析":"Save to restore native image analysis",
    "当前中转仅支持原生图片解析":"This relay supports native image analysis only",
    "保存目录":"Save folder",
    "图片保存路径已保存，立即用于新保存的图片。":"Image folder saved. Newly saved images use it immediately.",
    "当前中转暂不支持图片隔离，请升级中转后启用。":"Upgrade the forwarding service to enable image isolation.",
    "图片工具设置已保存，请重新加载 Codex 后继续使用。":"Image tool settings saved. Reload Codex before continuing.",
    "正在安装或检查独立图片工具…":"Installing or checking the isolated image reader…",
    "正在恢复图片工具配置…":"Restoring the image tool configuration…",
    "已自动安装独立图片工具并启用图片隔离，请重新加载 Codex。":"Isolated image reader installed and image isolation enabled. Reload Codex to apply.",
    "已保留现有独立图片工具并启用图片隔离，请重新加载 Codex。":"Existing isolated image reader preserved and image isolation enabled. Reload Codex to apply.",
    "已恢复原图片工具配置，请重新加载 Codex。":"Original image tool configuration restored. Reload Codex to apply.",
    "已从主请求移出 {count} 张图片；下方展示原始请求的脱敏副本。":"Moved {count} images outside the main request. The sanitized original request is shown below.",
    "独立图片解析请求：图片仅发送给本次解析，主会话只接收文字结果。":"Isolated image analysis request. The parent conversation receives text only.",
    "启动时自动接管全部 provider，并检测配置变化。重启 ChatGPT App 生效。":"Providers are detected and routed automatically at startup and when configuration changes. Restart the ChatGPT App to apply.",
    "Codex 请求优化器":"Codex Request Optimizer",
    "请求优化器":"Request Optimizer",
    "本机请求观察器":"Local request inspector",
    "连接中":"Connecting",
    "接入与设置":"Settings",
    "软件版本":"Software version",
    "GitHub 仓库":"GitHub repository",
    "检查更新":"Check for updates",
    "立即升级":"Install update",
    "更新内容":"Release notes",
    "版本导航":"Version navigation",
    "版本说明":"Version notes",
    "此版本未提供当前语言的更新内容":"Release notes for this version are unavailable in the selected language",
    "暂无更新内容，可重新检查更新":"Check for updates again to load release notes",
    "部分版本的更新内容暂不可用":"Release notes for some versions are temporarily unavailable",
    "最新版本：{version}":"Latest version: {version}",
    "可检查 GitHub 上的最新版本。":"Check GitHub for the latest release.",
    "正在检查更新…":"Checking for updates…",
    "已是最新版本。":"You are up to date.",
    "发现新版本，可以升级。":"A new version is available.",
    "升级期间中转服务平稳切换，可正常处理请求":"Requests continue as usual",
    "正在下载并校验升级包…":"Downloading and verifying the upgrade…",
    "正在升级，旧请求继续完成…":"Upgrading. Existing requests continue to completion…",
    "设置":"Settings",
    "语言":"Language",
    "界面语言":"Language",
    "界面主题":"Appearance",
    "浅色":"Light",
    "深色":"Dark",
    "无效的界面主题。":"Invalid appearance setting.",
    "界面主题未保存，请重试。":"Appearance could not be saved. Please try again.",
    "刷新":"Refresh",
    "入口端口":"Entry port",
    "中转入口":"Relay entry",
    "本机 Codex 连接中转服务的端口":"Port local Codex uses to connect to the relay",
    "保存端口":"Save port",
    "未接管":"Not routed",
    "未保存":"Unsaved",
    "重启 ChatGPT App 生效":"Restart the ChatGPT App to apply",
    "当前端口：{port}":"Current port: {port}",
    "待生效端口：{port}":"Pending port: {port}",
    "入口服务重新启动后应用新端口，重启 ChatGPT App 生效":"The new port is applied when the entry service restarts. Restart the ChatGPT App to apply",
    "已保存端口。入口服务重新启动后应用，重启 ChatGPT App 生效。":"Port saved. It will be applied when the entry service restarts. Restart the ChatGPT App to apply.",
    "端口设置已保存，当前端口无需切换。":"Port saved. The current port does not need to change.",
    "入口端口暂不可用。":"Entry port is unavailable.",
    "入口端口必须是 1024 到 65535 之间的整数。":"The entry port must be an integer between 1024 and 65535.",
    " · 保存后自动刷新":" · Auto refresh on save",
    "通用设置":"General settings",
    "共享功能":"Sharing features",
    "显示额度与网络共享页面":"Show the quota and network sharing page",
    "隐藏额度与网络共享页面":"Hide the quota and network sharing page",
    "运行设置":"Runtime settings",
    "开机启动":"Start with Windows",
    "登录 Windows 后自动启动":"Start automatically when you sign in to Windows",
    "开机启动仅支持已安装的 Windows 版本":"Start with Windows requires the installed Windows version",
    "无法读取开机启动状态，请重新保存设置":"The startup state could not be read. Save the settings again",
    "模型容量不足时自动重试":"Automatically retry when the model is at capacity",
    "容量不足重试":"Retry at capacity",
    "异常重试":"Retry request errors",
    "仅重试通用 Bad Request；字段或参数错误保持原样":"Retry only generic Bad Request errors; field and parameter errors pass through unchanged",
    "重试次数":"Retry count",
    "重试时间":"Retry wait",
    "本地设置":"Local setting",
    "上游要求（Retry-After）":"Upstream Retry-After",
    "未记录":"Not recorded",
    "未提供有效值":"No valid value provided",
    "次":"times",
    "保存运行设置":"Save runtime settings",
    "运行设置已保存。":"Runtime settings saved.",
    "会话":"Sessions",
    "搜索名称、ID 或 IP":"Search name, ID, or IP",
    "搜索会话名称、ID 或 IP":"Search sessions by name, ID, or IP",
    "选择 session_id":"Choose a session_id",
    "会话信息暂时不可用，正在重试。":"Session information is unavailable. Retrying.",
    "{count} 个会话":"{count} sessions",
    "请求记录":"Requests",
    "时间":"Time",
    "类型":"Type",
    "全部类型":"All types",
    "筛选类型":"Filter type",
    "大小":"Size",
    "网关实际上传正文大小（使用最终出口编码）":"Uploaded body size after final encoding",
    "状态":"Status",
    "筛选状态":"Filter status",
    "正在启动中转…":"Starting the forwarding service…",
    "正在加载会话…":"Loading sessions…",
    "正在加载更多记录…":"Loading more requests…",
    "转发中 —":"In flight —",
    "选择请求查看详情":"Select a request",
    "在左侧选择会话，从中间选择请求。":"Choose a session on the left, then a request in the middle.",
    "查看接入设置":"Connection settings",
    "请求详情":"Request details",
    "大小构成":"Size",
    "请求正文":"Request body",
    "正文视图":"Request body view",
    "聊天视图":"Chat view",
    "数据视图":"Data view",
    "没有可显示的消息或活动。":"No messages or activity to display.",
    "工具调用":"Tool call",
    "调用输入":"Call input",
    "工具返回":"Tool result",
    "脚本完成":"Script completed",
    "网页搜索":"Web search",
    "文件搜索":"File search",
    "电脑操作":"Computer use",
    "终端执行":"Shell command",
    "Agent 消息":"Agent message",
    "未记录消息时间":"Message time unavailable",
    "用户":"User",
    "复制 JSON":"Copy JSON",
    "导出 JSON":"Export JSON",
    "复制文本":"Copy text",
    "导出文本":"Export text",
    "展开更多…":"Show more…",
    "此请求没有可解析的 JSON 正文":"This request has no readable JSON body",
    "请求详情已回收，仅保留基本信息。":"Request details were removed; basic information is retained.",
    "已回收":"Removed",
    "JSON 路径不存在。":"JSON path not found.",
    "请求信息":"Request info",
    "搜索关键词或路径":"Search by keyword or path",
    "搜索内容或定位路径":"Search content or go to a path",
    "输入后自动搜索；以 / 开头的路径直接定位；清空后恢复完整内容":"Search automatically as you type; enter a path starting with / to navigate; clear to restore the full content",
    "查找":"Find",
    "关闭":"Close",
    "加载更多文字":"Load more text",
    "关闭设置":"Close settings",
    "Codex 接入":"Codex connection",
    "端口设置":"Port settings",
    "接入 Codex":"Connect Codex",
    "接入或恢复后，重启 ChatGPT App 生效。":"Restart the ChatGPT App after connecting or restoring the configuration.",
    "恢复未完成，请重试。":"The configuration was not restored. Try again.",
    "传输压缩":"Transfer compression",
    "接入 Codex 后可切换传输模式。":"Connect Codex to change the transfer mode.",
    "切换传输模式":"Change transfer mode",
    "切换为「优化」？将无损压缩请求正文，减小上传体积。":"Switch to Optimized? Request bodies will be losslessly compressed to reduce upload size.",
    "切换为「分析」？将关闭 zstd 传输压缩，继续记录和分析请求。":"Switch to Analysis? zstd transfer compression will be disabled while recording and analysis continue.",
    "确认后立即用于新请求，无需重启。":"Applies to new requests immediately after confirmation. No restart is needed.",
    "确认切换":"Confirm change",
    "正在切换…":"Switching…",
    "传输模式未保存，请重试。":"The transfer mode was not saved. Try again.",
    "已切换为优化。":"Switched to Optimized.",
    "已切换为分析。":"Switched to Analysis.",
    "分析":"Analysis",
    "无损压缩，减小上传体积，保留完整内容。":"Lossless compression reduces upload size while preserving the full content.",
    "不额外压缩，原样转发并分析请求。":"Forward and analyze requests without additional compression.",
    "zstd（推荐）":"zstd (recommended)",
    "压缩等级":"Compression level",
    "对话压缩":"Conversation compression",
    "3级":"Level 3",
    "6级":"Level 6",
    "{level}级":"Level {level}",
    "选择压缩等级":"Choose compression level",
    "选择对话压缩等级":"Choose conversation compression level",
    "选择图片压缩等级":"Choose image compression level",
    "关闭等级选择":"Close level selection",
    "基于120条请求、每级3轮测试估算，大小相对原始未压缩包，耗时为单次压缩中位数。":"Estimates from 120 requests tested three times per level; sizes are relative to uncompressed requests and times are median single-compression durations.",
    "基于7种生成测试图、每级3轮测试估算，大小相对原始未压缩包，耗时为单次压缩中位数。":"Estimates from seven generated test images tested three times per level; sizes are relative to uncompressed requests and times are median single-compression durations.",
    "原始请求＜1.5 MB":"Original <1.5 MB",
    "原始请求≥1.5 MB":"Original ≥1.5 MB",
    "等级":"Level",
    "请求大小变化":"Request size change",
    "压缩耗时":"Compression time",
    "切换为「优化」后可设置等级。":"Switch to Optimized to set the level.",
    "减小上传体积，保留完整内容。":"Reduce upload size while preserving the full content.",
    "超限兜底（试验）":"Oversize fallback (experimental)",
    "超限时自动压缩旧上下文":"Compact older context when uploads exceed the budget",
    "通过摘要缩短旧内容，可能损失细节并增加等待。":"Summarizes older content, which may lose details and add latency.",
    "上下文设置":"Context settings",
    "有效上下文":"Context window",
    "窗口上限":"Context window",
    "窗口上限（k）":"Context window (k)",
    "压缩阈值（k）":"Compaction threshold (k)",
    "单次请求可用的上下文上限，未设置时使用":"Maximum usable context per request. If unset, uses ",
    "触发会话压缩的上下文阈值，未设置时为窗口上限的 90%":"Context threshold for automatic compaction. If unset, uses 90% of the context window limit",
    "模型默认值":"Model defaults",
    "关闭模型默认值":"Close model defaults",
    "当前中转版本未提供模型默认值":"This relay version does not provide model defaults",
    "暂未读取到本机模型默认值":"No model defaults could be read from the local catalog",
    "默认":"Default",
    "调整有效上下文":"Adjust context window",
    "自动压缩阈值":"Auto-compaction threshold",
    "压缩阈值":"Auto-compaction threshold",
    "调整自动压缩阈值":"Adjust auto-compaction threshold",
    "保存上下文设置":"Save context settings",
    "恢复默认":"Restore defaults",
    "观察设置":"Capture settings",
    "上传预算（字节）":"Upload budget (bytes)",
    "存储容量":"Storage capacity",
    "记录条数":"Request count",
    "保留请求记录的数量上限":"Maximum number of saved requests",
    "请求记录占用的空间上限":"Maximum storage for request records",
    "settings.unit.requests":"req.",
    "详情上限不能大于记录上限":"The detail limit cannot exceed the request limit",
    "超出预算时标记超额，记录满后自动清理旧记录。":"Flag uploads over budget and remove older records when storage is full.",
    "保存观察设置":"Save capture settings",
    "用户消息":"User message",
    "助手消息":"Assistant message",
    "开发者指令":"Developer instructions",
    "系统指令":"System instructions",
    "推理（含密文）":"Reasoning (incl. ciphertext)",
    "推理密文":"Reasoning ciphertext",
    "推理非密文":"Other reasoning data",
    "函数工具返回":"Function tool output",
    "自定义工具返回":"Custom tool output",
    "函数工具调用":"Function tool call",
    "自定义工具调用":"Custom tool call",
    "增量工具目录":"Additional tools",
    "工具定义":"Tool definitions",
    "压缩触发项":"Compaction trigger",
    "压缩状态":"Compaction state",
    "压缩内容":"Compacted content",
    "待响应":"Pending",
    "响应中":"Streaming",
    "完成":"Complete",
    "客户端断开":"Client disconnected",
    "转发失败":"Relay error",
    "进程中断":"Interrupted",
    "上下文压缩":"Compaction",
    "对话生成":"Generation",
    "图片生成":"Image generation",
    "图片编辑":"Image edit",
    "缩图前转发请求":"Forwarded request before downscaling",
    "图片分辨率":"Image resolution",
    "参考图 {index}":"Reference image {index}",
    "编辑蒙版":"Edit mask",
    "参考图缩小":"Reference image downscaling",
    "工具搜索":"Tool search",
    "未知":"Unknown",
    "其他请求":"Other requests",
    "其他":"Other",
    "图片解析":"Image",
    "消息建议":"Suggest",
    "任务推荐":"Task suggestions",
    "自动标题":"Title",
    "会话索引":"Index",
    "子任务":"Subagent",
    "图片路径":"Image paths",
    "图片目录":"Image folder",
    "视图":"View",
    "记录":"Records",
    "趋势":"Trends",
    "会话请求趋势":"Session request trends",
    "请求大小":"Request size",
    "无请求时间段：{start} – {end}":"No requests: {start} – {end}",
    "已跳过空档":"Idle periods skipped",
    "阈值 {size}":"Limit {size}",
    "实际上传":"Uploaded size",
    "时间范围":"Time range",
    "时间位置":"Time position",
    "滚轮平移，Ctrl + 滚轮缩放":"Scroll to pan, Ctrl + scroll to zoom",
    "{hours} 小时":"{hours} h",
    "时间轴":"Time axis",
    "1 小时":"1 hour",
    "6 小时":"6 hours",
    "24 小时":"24 hours",
    "全部记录":"All retained",
    "机制标记":"Event markers",
    "输入 Token 随时间变化；悬停查看请求":"Input tokens over time. Hover to inspect requests.",
    "转发请求大小随时间变化；悬停查看请求":"Forwarded request size over time. Hover to inspect requests.",
    "正在加载趋势…":"Loading trends…",
    "暂时无法加载趋势，请稍后重试":"Trends could not be loaded. Retrying shortly.",
    "没有匹配的会话":"No matching sessions",
    "此时间范围内没有请求":"No requests in this time range",
    "暂无可确认的 Token 用量":"No confirmed token usage yet",
    "暂无可确认的请求大小":"No confirmed request size yet",
    "压缩事件不推测 Token 数值":"Token usage is not inferred for compaction events",
    "用量缺失或等待确认":"Usage is missing or pending",
    "未保存原生会话名称":"Native session name unavailable",
    "未知状态":"Unknown status",
    "筛选":"Filter ",
    "全部":"All",
    "未识别会话":"Unidentified session",
    "会话名称暂不可用":"Session name unavailable",
    "会话名称暂不可用，显示上次加载的名称":"Session name unavailable; showing the last loaded name",
    "临时图片分析":"Temporary image analysis",
    "{count} 个任务":"{count} tasks",
    "临时图片分析任务，未保存原生会话名称。":"Temporary image analysis task; no native session name was saved.",
    "未命名会话":"Untitled session",
    "会话索引 · ":"Session index · ",
    "包 ":"Size ",
    "尚未采集最终上传大小":"Final upload size not recorded",
    "最终上传正文：":"Final uploaded body: ",
    "未找到匹配的会话":"No matching sessions",
    "暂无会话":"No sessions yet",
    " · 输出 ":" · Output ",
    "等待请求完成":"Waiting for completion",
    "暂未读取到用量记录":"Usage not available yet",
    "正在读取 token 记录…":"Loading token usage…",
    "暂无对应的输入 Token 记录":"No matching input token usage",
    "输入上下文占用":"Input context usage",
    "请求完成并写入用量记录后显示，仅匹配本次请求。":"Shown after completion when usage can be matched to this request.",
    " 包":" requests",
    "没有符合筛选条件的请求。":"No requests match the filters.",
    "暂无请求记录。":"No requests yet.",
    "压缩 ":"Compacted ",
    " 次":" times",
    "复用摘要":"Reused summary",
    "查看 ":"View ",
    " 的请求":" request",
    "尚未采集出口大小":"Upload size not recorded",
    "会话未识别":"Session not identified",
    "\n已应用超限保护：":"\nOversize protection applied: ",
    " · 原始上传 ":" · Original upload ",
    "版本 ":"Version ",
    "界面 ":"UI ",
    " · 中转 ":" · Relay ",
    "当前界面与中转版本一致。":"The UI and relay use the same version.",
    "界面已更新，正在使用原有中转；中转新功能需要单独升级后生效。":"The UI is updated and uses the existing relay. New relay features require a separate upgrade.",
    "检测接入状态…":"Checking Codex connection…",
    "模型容量不足时等待后重试":"Wait and retry when the model is at capacity",
    "遇到通用 Bad Request 时自动重试":"Automatically retry generic Bad Request errors",
    "无法保存首次启动状态。":"Could not save the first-launch state.",
    "正在接入…":"Connecting…",
    "接入未完成，请检查 Codex 配置后重试。":"Connection incomplete. Check the Codex configuration and try again.",
    "已接入 Codex":"Connected to Codex",
    "未接入 Codex":"Not connected to Codex",
    "接入状态未知":"Connection status unknown",
    "记录 ":"Storage ",
    "转发中 ":"In flight ",
    " · 采集异常 ":" · Capture errors ",
    "当前中转暂不支持此功能":"This relay version does not support this feature",
    "无法读取 Codex 配置。":"Cannot read the Codex configuration.",
    "上下文配置读取失败：":"Failed to read context settings: ",
    "已保存，重启 ChatGPT App 生效。":"Saved. Restart the ChatGPT App to apply.",
    "设置未变化。":"Settings unchanged.",
    "网关上传正文":"Uploaded body",
    "正文未展开：":"Body not inspected: ",
    "正文为空":"Empty body",
    "。转发仍按原始正文进行。":". The original body is still forwarded.",
    "字段构成按未压缩 JSON 统计，各字段不能直接换算成独立的压缩上传大小。":"Field sizes use uncompressed JSON and cannot be converted into individual compressed upload sizes.",
    "超限兜底：原始上传 ":"Oversize fallback: original upload ",
    "；本次压缩 ":"; compactions ",
    "；复用已有摘要":"; reused summary",
    "；旧映射已清空":"; old mapping cleared",
    "。下方展示的是原始请求的脱敏副本。":". The original request is shown below as a redacted copy.",
    "字段名、标点及空白":"JSON overhead",
    "顶层字段":"Top-level fields",
    "input 字段构成":"input breakdown",
    "位置":"Index",
    "类型与内容摘要":"Type and preview",
    "原始字节":"Raw bytes",
    "加载中…":"Loading…",
    " 项":" items",
    "加载更多子节点…":"Load more children…",
    "根节点":"Root",
    "已显示 ":"Showing ",
    " 字符":" characters",
    "找到 ":"Found ",
    " 项（最多 60 项）":" matches (up to 60)",
    "还没有可比较的上一条同会话记录。会话 ID 未识别时不自动配对。":"No previous request for this session. Requests without a session ID are not paired automatically.",
    "相对上条请求":"Compared with the previous request",
    "网关上传正文变化":"Uploaded body change",
    "未压缩 JSON 变化":"Uncompressed JSON change",
    "字段":"Field",
    "之前":"Before",
    "当前":"Now",
    "差值":"Change",
    "字节":"Bytes",
    "请求概况":"Overview",
    "基本信息":"Basic information",
    "转发处理":"Forwarding",
    "独立会话名称":"Independent session name",
    "独立会话 ID":"Independent session ID",
    "结果":"Result",
    "总耗时":"Total time",
    "已结束":"Ended",
    "错误原因":"Error reason",
    "父会话名称":"Parent session name",
    "数据来源":"Source",
    "历史重建（大小为估算）":"Reconstructed history (estimated size)",
    "上传编码":"Upload encoding",
    "采集入口正文":"Captured body",
    "未压缩 JSON":"Uncompressed JSON",
    "模型":"Model",
    "未标记":"Not specified",
    "路径":"Path",
    "未识别":"Not identified",
    "请求正文 SHA-256":"Request body SHA-256",
    "响应状态":"Response status",
    "已中断":"Interrupted",
    "结束状态":"Final state",
    "响应 ID":"Response ID",
    "概要采集不完整":"Summary capture is incomplete",
    "未确认":"Unconfirmed",
    "尚未收到":"Not received yet",
    "响应头耗时":"Time to response headers",
    "采集点":"Capture point",
    "Codex 发送后、现有出口处理前":"After Codex sends, before outbound processing",
    "名称":"Name",
    "已开启请求压缩。":"Request compression enabled.",
    "已关闭请求压缩。":"Request compression disabled.",
    "已开启超限兜底。":"Oversize fallback enabled.",
    "已关闭超限兜底。":"Oversize fallback disabled.",
    "观察设置已保存。":"Capture settings saved.",
    "已接入。":"Connected. ",
    "已恢复原配置。":"Original configuration restored. ",
    "重启 ChatGPT App 生效。":"Restart the ChatGPT App to apply.",
    "compression.off":"Off"
  };
  let language = "zh";
  try { if(localStorage.getItem("packet-inspector-language")==="en")language="en"; } catch(_) {}
  const textNodes=[], attributes=[], boundText=new Map();
  const messagePrefixes=Object.keys(english).filter(key=>/[:：]\s*$/u.test(key)).sort((a,b)=>b.length-a.length);
  const walker=document.createTreeWalker(document.documentElement,NodeFilter.SHOW_TEXT);
  while(walker.nextNode()) {
    const node=walker.currentNode;
    if(!node.parentElement?.closest("script,style") && /[\u4e00-\u9fff]/.test(node.nodeValue)) {
      const original=node.nodeValue, content=original.trim(), key=node.parentElement?.dataset.i18n||content;
      textNodes.push({node,key,original,before:original.slice(0,original.indexOf(content)),after:original.slice(original.indexOf(content)+content.length)});
    }
  }
  for(const node of document.querySelectorAll("[data-hint],[placeholder],[aria-label]")) {
    for(const name of ["data-hint","placeholder","aria-label"]) {
      const value=node.getAttribute(name);
      if(value && /[\u4e00-\u9fff]/.test(value))attributes.push({node,name,value});
    }
  }
  function t(value) {
    if(language!=="en"||typeof value!=="string")return value;
    if(Object.hasOwn(english,value))return english[value];
    // Only known UI diagnostic prefixes are translated; paths, identifiers
    // and the original technical details after the prefix remain intact.
    const prefix=messagePrefixes.find(key=>value.startsWith(key));
    return prefix?english[prefix]+t(value.slice(prefix.length)):value;
  }
  function text(node,value) {
    const render=typeof value==="function"?value:()=>t(value);
    boundText.set(node,render);node.textContent=render();
  }
  function apply() {
    document.documentElement.lang=language==="en"?"en":"zh-CN";
    for(const {node,key,original,before,after} of textNodes)if(node.isConnected){
      const translated=t(key);
      node.nodeValue=translated===key?original:before+translated+after;
    }
    for(const {node,name,value} of attributes)if(node.isConnected)node.setAttribute(name,t(value));
    for(const [node,render] of boundText) {
      if(node.isConnected)node.textContent=render();else boundText.delete(node);
    }
    for(const button of document.querySelectorAll("#language-toggle [data-language]")) {
      button.setAttribute("aria-pressed",String(button.dataset.language===language));
    }
  }
  function setLanguage(value,{persist=true}={}) {
    const next=value==="en"?"en":"zh",changed=next!==language;
    language=next;
    if(persist)try {localStorage.setItem("packet-inspector-language",language);} catch(_) {}
    if(changed)apply();
  }
  // Shared by the desktop and tray. Sources mirror into fixed inline regions;
  // the floating fallback remains for older callers without an explicit target.
  function floatingFeedback() {
    const sources=[...document.querySelectorAll("[data-feedback-source]")].map(node=>({
      node,content:node,
      signature:"",timer:null,delay:Number(node.dataset.feedbackDelay)||0
    }));
    const popup=document.createElement("div"),content=document.createElement("div");
    popup.className="notice floating-feedback";popup.hidden=true;popup.setAttribute("aria-atomic","true");
    content.className="floating-feedback-content";
    popup.append(content);document.body.append(popup);
    if(typeof popup.showPopover==="function")popup.setAttribute("popover","manual");
    let active=null,locale=language,expiryTimer=null,inlineSequence=0;
    const inlineHosts=new Map();
    function resolve(anchor) {
      return anchor?.id?document.getElementById(anchor.id):null;
    }
    function snapshot(entry) {
      const {node}=entry;
      if(!node.isConnected)return null;
      let priority=0;
      for(let owner=node;owner;owner=owner.parentElement) {
        if(owner.hidden||(owner.tagName==="DIALOG"&&!owner.open))return null;
        if(owner.tagName==="DIALOG")priority+=20;
        if(owner.id==="sharing-inline-editor")priority+=10;
      }
      const clone=entry.content.cloneNode(true);
      for(const hidden of clone.querySelectorAll("[hidden],[data-notice-dismiss]"))hidden.remove();
      const value=clone.textContent.trim();
      if(!value)return null;
      const error=node.classList.contains("error")||(node.id!=="notice"&&node.getAttribute("role")==="alert")||!!clone.querySelector('.error,[data-state="error"]');
      const anchorId=error?"":node.dataset.feedbackAnchor||"",requested=Number(node.dataset.feedbackDuration);
      const duration=error?6000:Number.isFinite(requested)&&requested>0?Math.max(1000,Math.min(10000,requested)):3000;
      return {clone,error,anchorId,duration,priority:priority+(error?100:0)+(Number(node.dataset.feedbackPriority)||0),signature:JSON.stringify([value,error,anchorId,duration])};
    }
    function hide() {
      clearTimeout(expiryTimer);expiryTimer=null;
      popup.style.removeProperty("visibility");
      try {if(popup.matches(":popover-open"))popup.hidePopover();}catch(_) {}
      popup.hidden=true;active=null;
    }
    function dismiss() {hide();}
    function place() {
      // Measure in the top layer, then reveal only at the final position.
      popup.style.visibility="hidden";
      const dialogs=[...document.querySelectorAll("dialog[open]")];
      const dialog=document.activeElement?.closest("dialog[open]")||dialogs.at(-1),host=dialog||document.body;
      if(popup.parentElement!==host) {
        try {if(popup.matches(":popover-open"))popup.hidePopover();}catch(_) {}
        host.append(popup);
      }
      popup.style.removeProperty("inset");
      popup.style.setProperty("--feedback-right","20px");
      popup.style.setProperty("--feedback-bottom","20px");
      popup.style.setProperty("--feedback-width","360px");
      if(popup.hasAttribute("popover")) {
        try {if(!popup.matches(":popover-open"))popup.showPopover();}
        catch(_) {popup.removeAttribute("popover");} // Older WebViews use the dialog's own layer.
      }
      const anchor=resolve(active?.anchor);
      if(anchor?.getClientRects().length) {
        const target=anchor.getBoundingClientRect(),bounds=popup.getBoundingClientRect(),margin=12;
        if(target.bottom<=0||target.top>=innerHeight||target.right<=0||target.left>=innerWidth){hide();return;}
        const left=Math.max(margin,Math.min(target.right-bounds.width,innerWidth-bounds.width-margin));
        const preferred=target.top-bounds.height-8>=margin?target.top-bounds.height-8:target.bottom+8;
        const top=Math.max(margin,Math.min(preferred,innerHeight-bounds.height-margin));
        popup.style.inset=top+"px auto auto "+left+"px";
      }else if(active?.anchor)hide();
      popup.style.removeProperty("visibility");
    }
    function cleanClone(clone) {
      for(const node of [clone,...clone.querySelectorAll("[id],[data-feedback-source],[role],[aria-live]")]) {
        for(const attribute of ["id","data-feedback-source","data-feedback-target","role","aria-live"])node.removeAttribute(attribute);
      }
      return clone;
    }
    function present(entry,value) {
      if(active&&snapshot(active.entry)?.error&&!value.error&&active.entry!==entry&&!value.anchorId)return;
      const changed=!active||active.entry!==entry||active.signature!==value.signature;
      const anchor=changed?(value.anchorId?{id:value.anchorId}:null):active.anchor;
      const clone=cleanClone(value.clone);
      content.replaceChildren(clone);
      popup.classList.toggle("error",value.error);popup.setAttribute("role",value.error?"alert":"status");
      active={entry,anchor,signature:value.signature};popup.hidden=false;place();
      if(changed) {
        clearTimeout(expiryTimer);
        if(active)expiryTimer=setTimeout(dismiss,value.duration);
      }
    }
    function refresh() {
      const translated=locale!==language;locale=language;
      const candidates=[],inlineCandidates=new Map();
      for(const entry of sources) {
        const value=snapshot(entry),target=resolve({id:entry.node.dataset.feedbackTarget}),signature=value?.signature||"";
        if(target) {
          clearTimeout(entry.timer);entry.timer=null;
          if(!inlineHosts.has(target))inlineHosts.set(target,"");
          if(signature!==entry.signature||target!==entry.inlineTarget)entry.inlineStamp=++inlineSequence;
          entry.signature=signature;entry.inlineTarget=target;
          if(value){const list=inlineCandidates.get(target)||[];list.push({entry,value});inlineCandidates.set(target,list);}
          continue;
        }
        entry.inlineTarget=null;
        if(signature===entry.signature)continue;
        entry.signature=signature;clearTimeout(entry.timer);entry.timer=null;
        if(!value||translated)continue;
        if(entry.delay) {
          entry.timer=setTimeout(()=>{
            entry.timer=null;const latest=snapshot(entry);
            if(latest?.signature===signature)present(entry,latest);
          },entry.delay);
        }else candidates.push({entry,value});
      }
      for(const [host,previous] of inlineHosts) {
        const list=inlineCandidates.get(host)||[];
        list.sort((a,b)=>b.value.priority-a.value.priority||(b.entry.inlineStamp||0)-(a.entry.inlineStamp||0));
        const selected=list[0],signature=selected?selected.entry.node.id+selected.value.signature:"";
        if(signature===previous)continue;
        inlineHosts.set(host,signature);
        host.replaceChildren(...(selected?[cleanClone(selected.value.clone)]:[]));
        host.classList.toggle("error",!!selected?.value.error);
        host.setAttribute("role",selected?.value.error?"alert":"status");
        if(selected)host.dataset.hintOverflow="";
        else delete host.dataset.hintOverflow;
        for(const log of host.querySelectorAll(".settings-save-log"))log.scrollTop=log.scrollHeight;
      }
      if(active&&(!snapshot(active.entry)||active.entry.node.dataset.feedbackTarget))hide();
      candidates.sort((a,b)=>b.value.priority-a.value.priority);
      if(candidates.length)present(candidates[0].entry,candidates[0].value);
      else if(active)present(active.entry,snapshot(active.entry));
    }
    const observer=new MutationObserver(refresh),owners=new Set();
    for(const {node} of sources) {
      observer.observe(node,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:["hidden","class","data-state","data-feedback-anchor","data-feedback-duration","data-feedback-target","data-feedback-priority"]});
      for(let owner=node.parentElement;owner;owner=owner.parentElement)owners.add(owner);
    }
    for(const owner of owners)observer.observe(owner,{attributes:true,attributeFilter:["hidden","open"]});
    observer.observe(document.documentElement,{attributes:true,attributeFilter:["lang"]});
    const validating=new WeakSet();
    function validationText(input) {
      const value=input.validity;
      if(value.customError)return t(input.validationMessage);
      if(value.valueMissing)return t("请填写此项。");
      if(value.rangeUnderflow)return t("不能小于 {value}。").replace("{value}",input.min);
      if(value.rangeOverflow)return t("不能大于 {value}。").replace("{value}",input.max);
      if(value.stepMismatch)return t(input.id==="storage-limit"?"请输入整数。":"请输入符合步长要求的值。");
      if(value.tooShort||value.tooLong)return t("输入长度不符合要求。");
      if(value.patternMismatch)return t("输入格式不正确。");
      return t("请输入有效值。");
    }
    document.addEventListener("invalid",event=>{
      const input=event.target,scope=input.closest?.("[data-validation-feedback]");
      if(!scope)return;
      event.preventDefault();input.classList.add("input-invalid");input.setAttribute("aria-invalid","true");
      if(validating.has(scope))return;
      validating.add(scope);queueMicrotask(()=>validating.delete(scope));
      const source=document.getElementById(scope.dataset.validationFeedback);if(!source)return;
      const section=input.closest(".sharing-section");
      if(scope.id==="sharing-view"&&section)source.dataset.feedbackTarget=section.getAttribute("aria-labelledby")==="exit-section-title"?"exit-inline-feedback":"quota-inline-feedback";
      text(source,()=>{
        const label=input.labels?.[0]?.textContent.trim()||input.getAttribute("aria-label")||"";
        return (label?label+": ":"")+validationText(input);
      });
      source.classList.add("error");source.hidden=false;source.dataset.validationOwner=input.id;input.focus();
    },true);
    document.addEventListener("input",event=>{
      const input=event.target;if(input.getAttribute?.("aria-invalid")!=="true")return;
      input.classList.remove("input-invalid");input.setAttribute("aria-invalid","false");
      const scope=input.closest("[data-validation-feedback]"),source=scope&&document.getElementById(scope.dataset.validationFeedback);
      if(source?.dataset.validationOwner===input.id){text(source,"");source.classList.remove("error");delete source.dataset.validationOwner;}
    },true);
    function resetExpiredNotice(event) {
      const node=event.submitter||event.target?.closest?.('button,input,select,a,[role="button"]');
      if(node&&!node.closest(".inline-feedback .notice")) {
        // A new action may fail with the same text after its previous toast expired.
        if(!active) {const notice=document.getElementById("notice");if(notice)notice.hidden=true;}
      }
    }
    document.addEventListener("pointerdown",resetExpiredNotice,true);
    document.addEventListener("submit",resetExpiredNotice,true);
    document.addEventListener("input",resetExpiredNotice,true);
    document.addEventListener("change",resetExpiredNotice,true);
    document.addEventListener("keydown",event=>{
      if(event.key==="Escape"&&active){event.preventDefault();event.stopPropagation();dismiss();}
      else if(event.key==="Enter"||event.key===" ")resetExpiredNotice(event);
    },true);
    globalThis.addEventListener("resize",()=>{if(active)place();});
    document.addEventListener("scroll",()=>{if(active?.anchor)place();},true);
    refresh();
    return {dismiss,refresh};
  }
  // Only former title targets opt in. Never derive a hint from an arbitrary
  // label, accessible name or a descendant of a request body.
  function hoverHints(filter=(_node,text)=>text) {
    const selector="[data-hint],[data-hint-overflow]";
    const popup=document.createElement("div"),content=document.createElement("div");
    popup.className="hover-hint";popup.hidden=true;popup.setAttribute("role","tooltip");
    if(typeof popup.showPopover==="function")popup.setAttribute("popover","manual");
    popup.append(content);
    let anchor=null,openTimer,closeTimer,pointerX;
    function rememberPoint(event) {pointerX=event.clientX;}
    function hide() {
      anchor?.removeEventListener("pointermove",rememberPoint);
      clearTimeout(openTimer);clearTimeout(closeTimer);anchor=null;
      observer.disconnect();
      if(popup.hasAttribute("popover")&&popup.matches(":popover-open"))popup.hidePopover();
      popup.hidden=true;
    }
    function read(node) {
      const parts=[],data=node.dataset;
      const clipped=data.hintOverflow!==undefined&&(node.scrollWidth>node.clientWidth||node.scrollHeight>node.clientHeight);
      if(clipped)parts.push(data.hintOverflow||node.textContent.trim());
      if(data.hint)parts.push(data.hint);
      const text=parts.filter(Boolean).join("\n");
      return text&&(clipped||text!==node.textContent.trim())?filter(node,text):"";
    }
    function placement(node) {
      const rect=node.getBoundingClientRect(),gap=9,iconGap=12;
      let upper=rect.top-gap,lower=rect.bottom+gap;
      // A wide row can be several columns across. Freeze its anchor when shown.
      let center=rect.width>120?Math.max(rect.left,Math.min(pointerX,rect.right)):rect.left+rect.width/2;
      // Icon buttons can fill the entire title bar. Use the visible glyph for
      // spacing, keeping the interactive part of the hint outside the button.
      if(node.matches("button,a")&&!node.textContent.trim()){
        const icon=Array.from(node.children).find(child=>child.localName==="svg"&&child.getClientRects().length);
        if(icon){
          const glyph=icon.getBoundingClientRect();
          center=glyph.left+glyph.width/2;
          upper=Math.min(Math.floor(rect.top),Math.max(upper,glyph.top-iconGap));
          lower=Math.max(Math.ceil(rect.bottom),Math.min(lower,glyph.bottom+iconGap));
        }
      }
      return {center,upper,lower};
    }
    function show() {
      if(!anchor?.isConnected||!anchor.getClientRects().length)return hide();
      anchor.removeEventListener("pointermove",rememberPoint);
      const text=read(anchor);
      if(!text)return hide();
      const {center,upper,lower}=placement(anchor),margin=8;
      const parent=anchor.closest("dialog[open]")||document.body;
      if(popup.parentNode!==parent)parent.append(popup);
      content.textContent=text;
      popup.hidden=false;
      if(popup.hasAttribute("popover")&&!popup.matches(":popover-open")){
        try {popup.showPopover();} catch {popup.removeAttribute("popover");}
      }
      const width=popup.offsetWidth,height=popup.offsetHeight;
      const left=Math.max(margin,Math.min(center-width/2,innerWidth-width-margin));
      const above=upper-height>=margin||(lower+height>innerHeight-margin&&upper>innerHeight-lower);
      const top=above?upper-height:lower;
      popup.dataset.side=above?"above":"below";
      popup.style.setProperty("--hint-pointer",Math.max(11,Math.min(width-11,center-left))+"px");
      popup.style.left=Math.round(left)+"px";
      popup.style.top=Math.round(Math.max(margin,Math.min(top,innerHeight-height-margin)))+"px";
      observer.observe(anchor,{attributes:true,attributeFilter:["data-hint","data-hint-overflow"],childList:true,characterData:true,subtree:true});
    }
    // Observe only the currently visible source, never the whole request list.
    const observer=new MutationObserver(()=>{if(anchor&&read(anchor)!==content.textContent)hide();});
    document.addEventListener("pointerover",event=>{
      if(event.pointerType==="touch"||event.buttons)return;
      if(popup.contains(event.target)){clearTimeout(closeTimer);return;}
      const node=event.target.closest(selector);
      if(!node)return;
      if(node===anchor){clearTimeout(closeTimer);return;}
      hide();anchor=node;rememberPoint(event);
      anchor.addEventListener("pointermove",rememberPoint,{passive:true});
      openTimer=setTimeout(show,320);
    });
    document.addEventListener("pointerout",event=>{
      if(!anchor||(!anchor.contains(event.target)&&!popup.contains(event.target)))return;
      const next=event.relatedTarget;
      if(next&&(next.closest?.(selector)===anchor||popup.contains(next)))return;
      clearTimeout(openTimer);clearTimeout(closeTimer);
      if(popup.hidden||!next)hide();
      else closeTimer=setTimeout(hide,150);
    });
    document.addEventListener("keydown",event=>{if(anchor&&event.key==="Escape")hide();},true);
    document.addEventListener("pointerdown",event=>{if(anchor&&!popup.contains(event.target))hide();},true);
    document.addEventListener("scroll",event=>{if(anchor&&!popup.contains(event.target))hide();},true);
    window.addEventListener("resize",hide);window.addEventListener("blur",hide);
  }
  function labels(values) {return new Proxy(values,{get:(target,key)=>typeof target[key]==="string"?t(target[key]):target[key]});}
  apply();
  return {t,text,apply,setLanguage,labels,floatingFeedback,hoverHints,get language(){return language;}};
})();

function t(value) {return uiI18n.t(value);}
