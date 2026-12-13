"""阿里云 DNS OpenAPI 的最小 RPC 客户端。

只使用标准库，供「服务器设置」页面验证 AccessKey 和查看 DNS 记录；
所有错误信息都不包含 Secret。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone

ENDPOINT = "https://alidns.aliyuncs.com/"


class AliyunDnsError(RuntimeError):
    def __init__(self, message: str, code: str = ""):
        super().__init__(message)
        self.code = code


def _quote(value) -> str:
    return urllib.parse.quote(str(value), safe="")


def _sign(params: dict, secret: str) -> tuple[str, str]:
    canonical = "&".join(f"{_quote(key)}={_quote(params[key])}" for key in sorted(params))
    string_to_sign = "GET&%2F&" + _quote(canonical)
    digest = hmac.new(
        (secret + "&").encode("utf-8"),
        string_to_sign.encode("utf-8"),
        hashlib.sha1,
    ).digest()
    return canonical, base64.b64encode(digest).decode("ascii")


def _friendly(code: str, message: str) -> str:
    mapping = {
        "InvalidAccessKeyId.NotFound": "AccessKey ID 不存在，请检查是否复制完整",
        "InvalidAccessKeyId.Inactive": "AccessKey 已被禁用",
        "SignatureDoesNotMatch": "AccessKey Secret 不正确",
        "Forbidden.RAM": "该 AccessKey 没有 DNS 权限，请授予 AliyunDNSFullAccess",
        "DomainNotExist": "阿里云账号下找不到这个域名",
        "Throttling": "阿里云接口调用过于频繁，请稍后重试",
    }
    return mapping.get(code) or message or code or "阿里云接口调用失败"


def call(
    access_key: str,
    secret: str,
    action: str,
    params: dict | None = None,
    security_token: str = "",
    timeout: float = 10.0,
) -> dict:
    access_key = str(access_key or "").strip()
    secret = str(secret or "").strip()
    if not access_key or not secret:
        raise AliyunDnsError("尚未配置 AccessKey ID 和 Secret")

    query = {key: value for key, value in (params or {}).items() if value is not None}
    query.update(
        {
            "Action": action,
            "Format": "JSON",
            "Version": "2015-01-09",
            "AccessKeyId": access_key,
            "SignatureMethod": "HMAC-SHA1",
            "SignatureVersion": "1.0",
            "SignatureNonce": uuid.uuid4().hex,
            "Timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
    )
    token = str(security_token or "").strip()
    if token:
        query["SecurityToken"] = token

    canonical, signature = _sign(query, secret)
    url = f"{ENDPOINT}?{canonical}&Signature={_quote(signature)}"
    request = urllib.request.Request(
        url, headers={"User-Agent": "DragonServer/1.0", "Accept": "application/json"}
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        payload = {}
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = {}
        code = str(payload.get("Code") or "")
        message = str(payload.get("Message") or raw or f"HTTP {exc.code}")
        raise AliyunDnsError(_friendly(code, message), code) from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise AliyunDnsError(f"无法连接阿里云 DNS：{exc}") from None

    try:
        data = json.loads(body)
    except ValueError:
        raise AliyunDnsError("阿里云返回了无法解析的响应") from None
    if not isinstance(data, dict):
        raise AliyunDnsError("阿里云返回格式异常")
    if data.get("Code"):
        raise AliyunDnsError(
            _friendly(str(data.get("Code")), str(data.get("Message") or "")),
            str(data.get("Code")),
        )
    return data


def describe_records(
    access_key: str,
    secret: str,
    domain: str,
    security_token: str = "",
    timeout: float = 10.0,
) -> dict:
    """读取域名解析记录；返回 {total, records}，records 已裁剪为界面需要的字段。"""
    data = call(
        access_key,
        secret,
        "DescribeDomainRecords",
        {"DomainName": domain, "PageNumber": 1, "PageSize": 500},
        security_token=security_token,
        timeout=timeout,
    )
    raw = (data.get("DomainRecords") or {}).get("Record") or []
    records = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        records.append(
            {
                "rr": str(item.get("RR") or ""),
                "type": str(item.get("Type") or ""),
                "value": str(item.get("Value") or ""),
                "ttl": item.get("TTL"),
                "status": str(item.get("Status") or ""),
            }
        )
    try:
        total = int(data.get("TotalCount"))
    except (TypeError, ValueError):
        total = len(records)
    return {"total": total, "records": records}
