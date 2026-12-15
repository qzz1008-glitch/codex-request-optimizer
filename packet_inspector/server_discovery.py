"""Validate WSL distribution names and extra SSH destinations from settings."""
import ipaddress
import re


MAX_WSL = 8
MAX_SSH = 64


def ssh_destination(value):
    """Parse a destination, never a command line or an SSH URL."""
    error = "请输入 SSH 别名或 [用户@]主机[:端口]。"
    user, _, host = value.rpartition("@")
    if "@" in value and not re.fullmatch(r"[\w.][\w.-]*", user):
        raise ValueError(error)
    port = None
    if host.startswith("["):
        match = re.fullmatch(r"\[([a-fA-F0-9:.]+)\](?::([0-9]{1,5}))?", host)
        if not match:
            raise ValueError(error)
        host, port = match.groups()
        if ":" not in host:
            raise ValueError(error)
    elif host.count(":") == 1:
        host, port = host.split(":")
    if ":" in host:
        if not re.fullmatch("[a-fA-F0-9:.]+", host):
            raise ValueError(error)
        try:
            host = str(ipaddress.IPv6Address(host))
        except ValueError:
            raise ValueError(error) from None
    elif not re.fullmatch(r"[\w][\w.-]*", host):
        raise ValueError(error)
    if port is not None:
        if not re.fullmatch("[0-9]{1,5}", port) or not 1 <= int(port) <= 65535:
            raise ValueError(error)
        port = int(port)
    return (user + "@" if user else "") + host, port


def server_names(kind, targets):
    limit = MAX_WSL if kind == "wsl" else MAX_SSH
    if not isinstance(targets, list) or len(targets) > limit:
        raise ValueError("最多可配置 8 个 WSL 发行版。" if kind == "wsl" else "最多可配置 64 台 SSH 服务器。")
    names = {}
    for name in targets:
        if not isinstance(name, str):
            raise ValueError("服务器名称无效。")
        name = name.strip()
        if kind == "wsl":
            if not re.fullmatch(r"[\w.][\w .-]{0,127}", name) or name in {".", ".."}:
                raise ValueError("请输入 WSL 发行版名称。")
            key = name.casefold()
        else:
            if len(name) > 255:
                raise ValueError("服务器名称无效。")
            key = ssh_destination(name)
        names.setdefault(key, name)
    return list(names.values())


def server_targets(value, *, loading=False):
    if not isinstance(value, dict) or value.keys() - {"wsl", "ssh"}:
        if not loading:
            raise ValueError("服务器列表无效。")
        value = {}
    result = {}
    for kind in ("wsl", "ssh"):
        try:
            result[kind] = server_names(kind, value.get(kind, []))
        except ValueError:
            if not loading:
                raise
            # A broken saved list must not expand the set of machines we contact.
            result[kind] = []
    return result
