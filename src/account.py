#account.py
import os
import re
import json
from fastapi import APIRouter,Request , HTTPException, Depends, UploadFile  
from fastapi import APIRouter, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.security import OAuth2PasswordRequestForm
from fastapi.security import OAuth2PasswordBearer
from datetime import datetime, timedelta, timezone
from pydantic import BaseModel
import jwt
import base64
from fastapi.responses import FileResponse, Response ,JSONResponse
from fastapi import UploadFile, File
from PIL import Image
from datetime import datetime, timedelta
from typing import Optional
import io
import asyncio
from starlette.requests import cookie_parser
import src.config as config
import textwrap
from fastapi import Security
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
import Resource
import timestamp
import threading 

from starlette.websockets import WebSocketState , WebSocketDisconnect

DEFALUT_ADMIN = "dragon"
DEFALUT_ADMIN_PASSWORD = "881017"

roles = [ "User","Admin","SuperAdmin"]

default_profile = config.PythonConfig("config/default_profile.py",default_config={
        "password": "default_user",
        "nickname": "default_user",
        "description": "我是一个新用户，请尽快设置我的描述",
        "type": "user",
        "role" : [ "User" ],
        "WebSession" : "/chat/"
    })
overlay_profile = config.PythonConfig("config/overlay_profile.py",default_config={
        'system_prompt': [{
                'role':'system',
                'content': textwrap.dedent("""
                        请以人类的口吻回答问题，不要说明你是AI
                        根据对话推理新的对话内容，不要说无关内容
                        请用中文回答问题
                        """)
            }] 
        }); 

# 创建路由器
account_router = APIRouter()

# 定义账户目录
ACCOUNT_DIR = "account"

USERNAME_RE = re.compile(r"^[\w.\-]{1,64}$", re.UNICODE)


def validate_username(username):
    """用户名必须是单个路径组件，禁止 ..、路径分隔符和盘符。"""
    username = str(username or "")
    if not username or username in (".", "..") or not USERNAME_RE.match(username):
        raise ValueError("非法用户名")
    return username


def _read_secret_key(secret_path, retries=20):
    import time
    for index in range(retries):
        try:
            with open(secret_path, "r", encoding="utf-8") as f:
                value = f.read().strip()
            if len(value) >= 32:
                return value
        except OSError:
            pass
        if index + 1 < retries:
            time.sleep(0.05)
    return None


def _load_secret_key():
    """读取/生成 JWT 密钥。

    优先使用环境变量 DRAGON_JWT_SECRET，其次读取 account/.jwt_secret，
    首次运行时生成一个随机密钥并持久化。account/ 已被 .gitignore 忽略。
    多个服务进程可能同时启动，因此用 O_EXCL 原子创建，避免各进程拿到不同的密钥。
    """
    import secrets

    env_secret = os.environ.get("DRAGON_JWT_SECRET")
    if env_secret:
        return env_secret

    secret_path = os.path.join(ACCOUNT_DIR, ".jwt_secret")
    value = _read_secret_key(secret_path, retries=1)
    if value:
        return value

    value = secrets.token_urlsafe(48)
    try:
        os.makedirs(ACCOUNT_DIR, exist_ok=True)
        fd = os.open(secret_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.write(fd, value.encode("utf-8"))
        finally:
            os.close(fd)
        return value
    except FileExistsError:
        # 其他进程刚创建了密钥文件，读取它而不是另生成一个
        existing = _read_secret_key(secret_path)
        if existing:
            return existing
        return value
    except OSError:
        return value


# JWT 密钥：随机生成并持久化，避免使用硬编码弱密钥
SECRET_KEY = _load_secret_key()
ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE = 60*24 # 24小时
ACCESS_TOKEN_EXPIRE_ONEDAY = 60*24
ACCESS_TOKEN_EXPIRE_ONEWEEK = ACCESS_TOKEN_EXPIRE_ONEDAY*7
ACCESS_TOKEN_EXPIRE_ONEMONTH = ACCESS_TOKEN_EXPIRE_ONEDAY*30
ACCESS_TOKEN_EXPIRE_ONEYEAR = ACCESS_TOKEN_EXPIRE_ONEDAY*365
ACCESS_TOKEN_EXPIRE_NEVER = ACCESS_TOKEN_EXPIRE_ONEYEAR*100 # 100年



# 验证 JWT Token
oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/verify")

    
# 生成 JWT Token
def create_access_token(data: dict, expires_delta: Optional[timedelta] = ACCESS_TOKEN_EXPIRE):
    to_encode = data.copy()
    expire = datetime.now(timezone.utc) + timedelta(minutes=expires_delta)
    to_encode.update({"exp": expire})
    encoded_jwt = jwt.encode(to_encode, SECRET_KEY, algorithm=ALGORITHM)
    return encoded_jwt


# 添加 security 实例
security = HTTPBearer()

async def verfiy_by_token(token):
    try:
        if token.startswith("Bearer "):
            token = token.split(" ")[1]
        if token.startswith("bearer "):
            token = token.split(" ")[1]
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        # 检查token是否过期
        if datetime.now(timezone.utc) > datetime.fromtimestamp(payload["exp"], tz=timezone.utc):
            raise HTTPException(
                status_code=401,
                detail="Token已过期",
                headers={"WWW-Authenticate": "Bearer"},
            )
        return payload
    except jwt.PyJWTError as e:
        raise HTTPException(
            status_code=401,
            detail="Invalid token",
            headers={"WWW-Authenticate": "Bearer"},
        )

def create_user(username :str,password :str,nickname :str = None,role :list = None):

    # 检查用户名和密码是否合法
    if not username or not password:
        raise HTTPException(status_code=400, detail="用户名和密码不能为空")
    try:
        username = validate_username(username)
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")

    # 如果没有提供昵称，使用用户名作为昵称
    if not nickname:
        nickname = username

    

    # 构建用户目录路径
    user_dir = os.path.join(ACCOUNT_DIR, username)

    # 检查用户目录是否已存在
    if not os.path.exists(user_dir):
        # 创建用户目录
        os.makedirs(user_dir)

    # 构建账户信息文件路径
    account_file = os.path.join(user_dir, "profile.json")

    # 创建账户信息文件
    account_info = default_profile.instance();
    # 读取并修改账户信息
    try:
        account_info["password"] = password
        account_info["nickname"] = nickname
        if role is not None:
            account_info["role"] = role
        with open(account_file, 'w', encoding='utf-8') as f:
            json.dump(account_info, f, ensure_ascii=False)
    except Exception as e:
        raise HTTPException(status_code=500, detail="修改账户信息失败")

    return {"message": "注册成功"}

def verfiy_by_userpassword(username :str ,password :str):
     # 检查用户名和密码是否合法
    if not username or not password:
        raise HTTPException(status_code=400, detail="用户名和密码不能为空")
    try:
        username = validate_username(username)
    except ValueError:
        raise HTTPException(status_code=401, detail="用户名或密码错误")

    # 构建用户目录路径
    user_dir = os.path.join(ACCOUNT_DIR, username)

    
    # 构建账户信息文件路径
    account_file = os.path.join(user_dir, "profile.json")

    # 读取账户信息
    try:
        with open(account_file, 'r', encoding='utf-8') as f:
            account_info = json.load(f)
    except Exception as e:
        if username == DEFALUT_ADMIN:
            create_user(DEFALUT_ADMIN,DEFALUT_ADMIN_PASSWORD,role=["Admin" ,"SuperAdmin"]);
            return True;
        elif username == "guest":
            create_user("guest","guest","guest",["User"])
            return True;
        raise HTTPException(status_code=500, detail="读取账户信息失败")
    # 验证密码
    if account_info.get("password") == password:
        # 生成 JWT Token
        return True;
    else:
        raise HTTPException(status_code=401, detail="用户名或密码错误")
      

   
    
async def verfiy_by_request(request):
    # WebSocket 不受同源策略保护：用户站点可以带着主站 cookie 发起握手，
    # 因此必须在握手阶段校验 Origin，避免子域冒充主站连接实时接口。
    if getattr(request, "scope", {}).get("type") == "websocket":
        origin = request.headers.get("origin")
        if origin:
            try:
                from src.http_security import request_origin_ok
            except Exception:
                request_origin_ok = None
            # 反向代理会改写 Host（8800/8900 → 8805），优先用代理注入的原始 Host。
            # WebSocket 握手的自定义头浏览器无法伪造，代理只在本机回环注入。
            host_header = (
                request.headers.get("x-dragon-forwarded-host")
                or request.headers.get("host", "")
            )
            if request_origin_ok is None or not request_origin_ok(origin, host_header):
                raise HTTPException(status_code=403, detail="origin rejected")

    auth_header = request.headers.get("Authorization")
    
    if auth_header == "guest":
        request.username = "guest"
        return request
    elif auth_header and auth_header.startswith("Basic "):
        try:
        # 解析 Base64 编码的认证信息
            encoded_credentials = auth_header.split(" ")[1]
            decoded_credentials = base64.b64decode(encoded_credentials).decode("utf-8")
            username, password = decoded_credentials.split(":", 1)
            credentials = HTTPBasicCredentials(username=username, password=password)
            if verfiy_by_userpassword(credentials.username, credentials.password) is False:
                raise HTTPException(
                    status_code=401,
                    detail="Invalid username or password",
                    headers={"WWW-Authenticate": 'Basic realm="WebDAV Service"'},
                )
            else:
                request.username = username
                return request
        except (ValueError, UnicodeDecodeError):
            raise HTTPException(
                status_code=401,
                detail="Invalid authentication credentials",
                headers={"WWW-Authenticate": 'Basic realm="WebDAV Service"'},
            )
    elif auth_header and auth_header.startswith("Bearer "):
        # 解析 Bearer 令牌
        try:
            payload = await verfiy_by_token(auth_header)
            request.username = payload.get("username")
            return request
        except HTTPException as e:
            raise HTTPException(
                status_code=401,
                detail="Invalid token",
                headers={"WWW-Authenticate": 'Bearer realm="WebDAV Service"'},
            )
    
    cookie_token = request.cookies.get("token",None)
    if cookie_token is not None:
        payload = await verfiy_by_token(cookie_token)
        request.username = payload.get("username")
        return request

    cookie = request.headers.get("cookie", None)
    if cookie and "token=" in cookie:
        cookie_token = cookie.split("token=")[1].split(";")[0]
        payload = await verfiy_by_token(cookie_token)
        request.username = payload.get("username")
        return request
    else:
        cookie_token = None

    url_token = request.query_params.get("token",None)
    if url_token is not None:
        payload = await verfiy_by_token(url_token)
        request.username = payload.get("username")
        return request
    
    raise HTTPException(
        status_code=401,
        detail="Invalid authentication method",
        headers={"WWW-Authenticate": 'Basic realm="WebDAV Service"'},
    )

async def VerfiyHTTPBearer(credentials: HTTPAuthorizationCredentials = Security(security)):
    token = credentials.credentials  # 从请求头中获取token
    return await verfiy_by_token(token);


# 定义用户信息模型
class User(BaseModel):
    username: str
    nickname: str

#{"password": "aaa", "nickname": "\u4e8c\u59d0\u5a01\u6b66" ,"description" : "none"}
# 注册接口
@account_router.post("/api/register")
async def register(request: Request, data: dict):
    # 公开注册已关闭：只允许 SuperAdmin 创建账号。
    await verfiy_by_request(request)
    if not is_superadmin(request.username):
        raise HTTPException(status_code=403, detail="仅 SuperAdmin 可以创建用户")
    # 从请求数据中获取用户名和密码
    username = data.get("username")
    password = data.get("password")
    nickname = data.get("nickname")

    try:
        username = validate_username(username)
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")

    # 构建用户目录路径
    user_dir = os.path.join(ACCOUNT_DIR, username)

    # 检查用户目录是否已存在
    if os.path.exists(user_dir):
        raise HTTPException(status_code=409, detail="用户名已存在")


    return create_user(username,password,nickname)
    



def get_profile(username):
    username = validate_username(username)
    profile_path = os.path.join(ACCOUNT_DIR, username, "profile.json")
    profile_data = {}
    if os.path.exists(profile_path):
        with open(profile_path, 'r', encoding='utf-8') as f:
            profile_data = json.load(f)
            profile_data.pop("password", None)# 移除敏感信息
            profile_data["username"] = username # 添加用户名

    else:
        raise Exception("用户资料不存在")
    
    #全局覆盖profile.json,有一些特殊全局配置优先级最高,无论用户最终如何修改，都会覆盖用户最终的配置
    overlay_path = os.path.join(ACCOUNT_DIR, "profile.json")
    if os.path.exists(overlay_path):
        with open(overlay_path, 'r', encoding='utf-8') as f:
            overlay_data = json.load(f)
            profile_data.update(overlay_data)

    
    
    

    profile_data.update(overlay_profile.instance())

    # AI 能力权限：SuperAdmin 无条件全部开启，其他用户由 SuperAdmin 在用户管理中
    # 分别控制「服务器 AI / 本地 AI / 客户端 AI（P2P）」。
    profile_roles = profile_data.get("role") or []
    if isinstance(profile_roles, str):
        profile_roles = [profile_roles]
    if "SuperAdmin" in profile_roles:
        profile_data["ai_server_enabled"] = True
        profile_data["ai_local_enabled"] = True
        profile_data["ai_p2p_enabled"] = True
        profile_data["ai_chat_enabled"] = True
    else:
        has_new_keys = any(key in profile_data for key in AI_PERMISSION_FIELDS)
        if has_new_keys:
            for key in AI_PERMISSION_FIELDS:
                profile_data[key] = bool(profile_data.get(key))
        else:
            # 兼容旧资料：只有 ai_chat_enabled 时，三个能力同时继承旧开关。
            legacy = bool(profile_data.get("ai_chat_enabled"))
            for key in AI_PERMISSION_FIELDS:
                profile_data[key] = legacy
        profile_data["ai_chat_enabled"] = any(
            bool(profile_data.get(key)) for key in AI_PERMISSION_FIELDS
        )
    return profile_data


AI_PERMISSION_FIELDS = ("ai_server_enabled", "ai_local_enabled", "ai_p2p_enabled")


def get_ai_permissions(username):
    """SuperAdmin 授予该用户的 AI 能力上限：server_ai / local_ai / p2p_ai。"""
    try:
        profile = get_profile(username)
    except Exception:
        return {"server_ai": False, "local_ai": False, "p2p_ai": False}
    return {
        "server_ai": bool(profile.get("ai_server_enabled")),
        "local_ai": bool(profile.get("ai_local_enabled")),
        "p2p_ai": bool(profile.get("ai_p2p_enabled")),
    }


def can_use_ai_chat(username):
    """当前用户是否允许使用 AI 对话；SuperAdmin 始终允许。"""
    try:
        if is_superadmin(username):
            return True
        permissions = get_ai_permissions(username)
        return any(permissions.values())
    except Exception:
        return False


_AI_PERMISSION_TO_PREF = {
    "ai_server_enabled": "server_ai",
    "ai_local_enabled": "local_ai",
    "ai_p2p_enabled": "p2p_ai",
}


def _sync_user_ai_preferences(username, permissions):
    """SuperAdmin 授权开启某能力时，同步把该用户对应的使用开关设为开启。"""
    try:
        username = validate_username(username)
    except ValueError:
        return
    path = os.path.join(ACCOUNT_DIR, username, "agent_settings.json")
    data = {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            saved = json.load(f)
        if isinstance(saved, dict):
            data = saved
    except (OSError, ValueError):
        data = {}
    changed = False
    for profile_key, pref_key in _AI_PERMISSION_TO_PREF.items():
        if permissions.get(profile_key) and not bool(data.get(pref_key)):
            data[pref_key] = True
            changed = True
    if not changed:
        return
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except OSError:
        pass


def get_roles(username):
    try:
        roles = (get_profile(username) or {}).get("role") or []
    except Exception:
        return []
    if isinstance(roles, str):
        roles = [roles]
    return [str(role) for role in roles]


def is_superadmin(username):
    return "SuperAdmin" in get_roles(username)


def save_profile(username, profile_data):
    username = validate_username(username)
    profile_path = os.path.join(ACCOUNT_DIR, username, "profile.json")
    if not os.path.exists(profile_path):
        raise Exception("用户资料不存在")
    
    # 读取现有配置
    with open(profile_path, 'r', encoding='utf-8') as f:
        current_profile = json.load(f)

    # 更新配置，但保留密码不变
    current_profile.update({
        k: v for k, v in profile_data.items()
        if k != "username"  # 防止修改用户名
        if k != "password"  # 防止修改密码
    })

    # 保存更新后的配置
    with open(profile_path, 'w', encoding='utf-8') as f:
        json.dump(current_profile, f,ensure_ascii=False)

def change_password(username, new_password):
    username = validate_username(username)
    profile_path = os.path.join(ACCOUNT_DIR, username, "profile.json")
    if not os.path.exists(profile_path):
        raise Exception("用户资料不存在")
    with open(profile_path, 'r', encoding='utf-8') as f:
        current_profile = json.load(f)
    current_profile["password"] = new_password
    with open(profile_path, 'w', encoding='utf-8') as f:
        json.dump(current_profile, f,ensure_ascii=False)

@account_router.get("/api/profile/{username}")
async def api_get_profile(request :Request,username: str):
    try:
        await verfiy_by_request(request);
        return get_profile(username)
    except Exception as e:
        raise HTTPException(status_code=404, detail="用户资料不存在")


@account_router.post("/api/update_profile")
async def api_update_profile(request :Request,data: dict):
    await verfiy_by_request(request)
    current_user = getattr(request, "username", None)
    if not current_user:
        raise HTTPException(status_code=401, detail="未登录")

    target_user = request.headers.get("username") or current_user
    try:
        target_user = validate_username(target_user)
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")

    current_roles = get_roles(current_user)
    if target_user != current_user and \
            not any(role in ("Admin", "SuperAdmin") for role in current_roles):
        raise HTTPException(status_code=403, detail="只有管理员可以修改其他用户资料")

    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="请求格式错误")

    # 用户名和密码不能通过资料接口修改；role/type/AI 能力权限只有 SuperAdmin 能改
    updates = {k: v for k, v in data.items() if k not in ("username", "password")}
    if "SuperAdmin" not in current_roles:
        try:
            existing = get_profile(target_user)
        except Exception:
            existing = {}
        if "role" in updates and updates.get("role") != existing.get("role"):
            raise HTTPException(status_code=403, detail="只有 SuperAdmin 可以修改角色")
        if "type" in updates and updates.get("type") != existing.get("type"):
            raise HTTPException(status_code=403, detail="只有 SuperAdmin 可以修改用户类型")
        if "ai_chat_enabled" in updates and bool(updates.get("ai_chat_enabled")) != bool(
            existing.get("ai_chat_enabled")
        ):
            raise HTTPException(status_code=403, detail="只有 SuperAdmin 可以修改 AI 能力权限")
        for key in AI_PERMISSION_FIELDS:
            if key in updates and bool(updates.get(key)) != bool(existing.get(key)):
                raise HTTPException(status_code=403, detail="只有 SuperAdmin 可以修改 AI 能力权限")
        updates.pop("role", None)
        updates.pop("type", None)
        updates.pop("ai_chat_enabled", None)
        for key in AI_PERMISSION_FIELDS:
            updates.pop(key, None)
    else:
        try:
            existing = get_profile(target_user)
        except Exception:
            existing = {}
        new_keys = [key for key in AI_PERMISSION_FIELDS if key in updates]
        if new_keys:
            perms = {
                key: bool(updates.get(key, existing.get(key)))
                for key in AI_PERMISSION_FIELDS
            }
            updates.update(perms)
            updates["ai_chat_enabled"] = any(perms.values())
        elif "ai_chat_enabled" in updates:
            # 兼容旧客户端：单个 AI 对话开关同时控制三个能力。
            legacy = bool(updates.get("ai_chat_enabled"))
            for key in AI_PERMISSION_FIELDS:
                updates[key] = legacy
            updates["ai_chat_enabled"] = legacy

    try:
        save_profile(target_user, updates)
        if "SuperAdmin" in current_roles and any(
            key in updates for key in AI_PERMISSION_FIELDS
        ):
            _sync_user_ai_preferences(
                target_user,
                {key: bool(updates.get(key)) for key in AI_PERMISSION_FIELDS},
            )
        return {"message": "更新成功"}
    except Exception as e:
        raise HTTPException(status_code=404, detail=f"无法更新用户资料:{e}")

    

@account_router.post("/api/change_password")
async def api_change_password(request :Request,data: dict):
    await verfiy_by_request(request)
    current_user = getattr(request, "username", None)
    if not current_user:
        raise HTTPException(status_code=401, detail="未登录")
    new_password = data.get("new_password")

    if not new_password:
        raise HTTPException(status_code=400, detail="新密码不能为空")

    # 默认修改自己的密码；管理员可以通过 username 头修改他人密码
    target_user = request.headers.get("username") or current_user
    if target_user != current_user:
        try:
            roles = (get_profile(current_user) or {}).get("role") or []
        except Exception:
            roles = []
        if "SuperAdmin" not in roles:
            raise HTTPException(status_code=403, detail="只有 SuperAdmin 可以修改其他用户的密码")

    try:
        change_password(target_user, new_password)
    except Exception as e:
        raise HTTPException(status_code=500, detail="保存新密码失败")

    return {"message": "密码修改成功"}

# 获取用户头像
@account_router.get("/api/get_avatar/{username}")  # 修改为GET请求并使用路径参数
async def get_avatar(request :Request,username: str):
    try:
        await verfiy_by_request(request)
        username = validate_username(username)
        avatar_path = os.path.join(ACCOUNT_DIR, username, "avatar.png")

        if not os.path.exists(avatar_path):
            # 返回空响应体并设置正确headers
            return Response(status_code=204, headers={"Content-Length": "0"})

        return FileResponse(avatar_path)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))# 上传头像
    
def save_avatar(image :Image,username :str):
    username = validate_username(username)
    # 调整图片大小
    image.thumbnail((256, 256))

    # 确保用户目录存在
    user_dir = os.path.join(ACCOUNT_DIR, username)
    if not os.path.exists(user_dir):
        os.makedirs(user_dir)

    # 保存头像
    avatar_path = os.path.join(user_dir, "avatar.png")
    image.save(avatar_path)
@account_router.post("/api/upload_avatar")
async def upload_avatar(request :Request,avatar: UploadFile = File(...)):
    await verfiy_by_request(request)
    current_user = getattr(request, "username", None)
    if not current_user:
        raise HTTPException(status_code=401, detail="未登录")
    target_user = request.headers.get("username") or current_user
    try:
        target_user = validate_username(target_user)
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")
    if target_user != current_user and \
            not any(role in ("Admin", "SuperAdmin") for role in get_roles(current_user)):
        raise HTTPException(status_code=403, detail="只有管理员可以修改其他用户头像")
    try:
        # 读取并处理图片
        contents = await avatar.read()
        image = Image.open(io.BytesIO(contents))
        save_avatar(image, target_user)
        return {"message": "头像上传成功"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# 验证接口
@account_router.post("/api/verify")
async def verify(data: dict):
    # 从请求数据中获取用户名和密码
    username = data.get("username")
    password = data.get("password")

    if(verfiy_by_userpassword(username,password)):
        access_token = create_access_token(data={
            "username": username,
            })
        return {
            "message": "验证成功",
            "access_token": access_token,
            "token_type": "bearer"
        }


    
@account_router.post("/api/delete_user")
async def delete_user(request :Request, data: dict):
    await verfiy_by_request(request)
    if "SuperAdmin" not in get_roles(request.username):
        raise HTTPException(status_code=403, detail="只有 SuperAdmin 可以删除用户")
    # 从请求数据中获取要删除的用户名
    username = data.get("username")
    if not username:
        raise HTTPException(status_code=400, detail="用户名不能为空")
    try:
        username = validate_username(username)
    except ValueError:
        raise HTTPException(status_code=400, detail="用户名包含非法字符")
    if username == request.username:
        raise HTTPException(status_code=400, detail="不能删除当前登录用户")

    # 检查用户是否存在
    user_dir = os.path.join(ACCOUNT_DIR, username)
    if not os.path.exists(user_dir):
        raise HTTPException(status_code=404, detail="用户不存在")

    try:
        # 递归删除用户目录及其所有内容
        import shutil
        shutil.rmtree(user_dir)
        try:
            from src.sharing import store as share_store
            share_store.purge_owner(username)
        except Exception:
            # 公开接口每次也会检查账号是否存在，清理失败不会让失效分享继续可访问。
            pass
        return {"message": "用户删除成功"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"删除用户失败: {str(e)}")


import uuid

# 配置参数
MAX_CONNECTIONS_PER_USER = 120  # 每个用户的最大连接数

class UserWebsocket():
    def __init__(self,socket: WebSocket, username: str):
        try:
            self.ws = socket;
            self.username = username;  # 保存用户名
            self.session_id = str(uuid.uuid4())[:8]  # 生成唯一会话ID
            self.queue = asyncio.Queue();
            
            # 启动发送和接收消息的异步任务
            self.send_task = asyncio.create_task(self.send_messages_task())
            self.recv_task = asyncio.create_task(self.recv_messages_task())

        except WebSocketDisconnect:
            print(f"{username} disconnected from WebSocket.")
        except Exception as e:
            print(f"Error handling WebSocket connection: {e}")
        
    async def cleanup(self):
        """异步清理资源"""
        try:
            self.send_task.cancel()
            self.recv_task.cancel()
            if self.ws is not None and self.is_connected():
                await self.ws.close()
                self.ws = None
            # 从active_connections中移除
            if self.username in active_connections and self.session_id in active_connections[self.username]:
                del active_connections[self.username][self.session_id]
                print(f"{self.username} (session {self.session_id}) removed from active_connections")
                # 如果该用户没有任何连接了，清理用户名键
                if not active_connections[self.username]:
                    del active_connections[self.username]
        except Exception as e:
            print(f"Error during cleanup: {e}")
    
    def __del__(self):
        # 不要在__del__中调用异步方法，使用同步方式进行基本清理
        try:
            self.send_task.cancel()
            self.recv_task.cancel()
        except RuntimeError as e:
            pass
        # 异步close操作应在cleanup方法中完成

        
    async def send_messages_task(self):
        while True:
            try:
                # 异步获取消息
                message = await self.get()
                if not self.is_connected():
                    break
                # 使用 create_task 异步发送消息，不阻塞主循环
                asyncio.create_task(self._send_message_async(message))
            except WebSocketDisconnect:
                break
            except Exception as e:
                print(f"Error sending message to client: {e}")
                break
        # 连接断开时清理资源
        await self.cleanup()
    
    async def _send_message_async(self, message):
        """异步发送单个消息的辅助方法"""
        try:
            if self.is_connected():
                await self.ws.send_text(message)
        except Exception as e:
            print(f"Error in async message sending: {e}")

    async def recv_messages_task(self):
        while True:
            try:
                # 接收客户端发送的消息
                client_message = await self.ws.receive_text()
                try:
                    recv_json = json.loads(client_message)
                    if "tag" in recv_json:
                        tag = recv_json["tag"]
                        if tag in recv_messages_pool:
                            # 使用 create_task 异步执行回调函数，不阻塞主循环
                            asyncio.create_task(recv_messages_pool[tag](self,recv_json.get("body",None)))
                except json.JSONDecodeError as e:
                    print(f"Error decoding JSON: {e}")
                    pass
                for recv in recv_all_messages_pool:
                    # 同样异步执行所有消息的回调函数
                    asyncio.create_task(recv(self,client_message))
                #print(f"Received message from {self.username}: {client_message}")
                # 这里可以添加处理客户端消息的逻辑
            except WebSocketDisconnect:
                break
            except Exception as e:
                print(f"Error receiving message from client: {e}")
                break
        # 连接断开时清理资源
        await self.cleanup()

    async def wait_finish(self):
        # 等待任务完成
        try:
            await asyncio.gather(self.send_task, self.recv_task)
        except asyncio.CancelledError:
            # 任务被取消时正常处理
            pass

    def is_connected(self):
        return self.ws != None and self.ws.client_state == WebSocketState.CONNECTED and self.ws.application_state == WebSocketState.CONNECTED
    async def get(self):
        return await self.queue.get()
    def put(self,message):
        if self.is_connected():
            self.queue.put_nowait(message)

active_connections = {}  # 嵌套字典: {username: {session_id: UserWebsocket实例}}
recv_messages_pool = {} 
recv_all_messages_pool = [];

# 安全获取或创建事件循环
try:
    main_loop = asyncio.get_event_loop()
    if not main_loop.is_running():
        threading.Thread(target=main_loop.run_forever, daemon=True).start()
except RuntimeError:
    # 在没有当前事件循环的线程中创建新的事件循环
    main_loop = asyncio.new_event_loop()
    asyncio.set_event_loop(main_loop)
    threading.Thread(target=main_loop.run_forever, daemon=True).start()

def send_to_all_clients_raw(msg):
    active_connections_copy = active_connections.copy()
    for username, sessions in active_connections_copy.items():
        for session_id, user_ws in sessions.items():
            user_ws.put(msg)

def send_to_all_clients(tag,body):
    msg = json.dumps({"tag":tag,"body":body})
    send_to_all_clients_raw(msg)

def send_to_clients(username: str, message: str):
    # 向指定用户的所有连接发送消息
    async def send():
        try:
            if username in active_connections:
                sessions_copy = active_connections[username].copy()
                for session_id, user_ws in sessions_copy.items():
                    user_ws.put(message)
        except Exception as e:
            print(f"Error sending message to client: {e}")

    asyncio.run_coroutine_threadsafe(send, main_loop)

def send_to_specific_session(username: str, session_id: str, message: str):
    # 向指定用户的特定会话发送消息
    async def send():
        try:
            if username in active_connections and session_id in active_connections[username]:
                active_connections[username][session_id].put(message)
        except Exception as e:
            print(f"Error sending message to specific session: {e}")

    asyncio.run_coroutine_threadsafe(send, main_loop)

def recv_messages(tag):
    def decorator(func):
        # 直接将 func 注册到 recv_messages_pool 中
        if tag == "*":
            recv_all_messages_pool.append(func)
        else:
            recv_messages_pool[tag] = func
        return func
    return decorator

#注册全局消息处理函数
@recv_messages("*")
async def deal_with_all(uws :UserWebsocket,body :dict):
    #print(body)
    pass

# 连接管理消息处理函数
@recv_messages("connection_management")
async def handle_connection_management(uws: UserWebsocket, body: dict):
    """
    处理连接管理相关的消息，包括：
    - list_connections: 列出用户的所有连接
    - disconnect_session: 断开特定会话
    - disconnect_other_sessions: 断开除当前会话外的所有会话
    """
    action = body.get("action")
    
    if action == "list_connections":
        # 列出用户的所有连接
        connections_info = []
        if uws.username in active_connections:
            for session_id, session_ws in active_connections[uws.username].items():
                connections_info.append({
                    "session_id": session_id,
                    "is_current": session_id == uws.session_id,
                    "connected_at": "(timestamp)",  # 可以添加时间戳功能
                })
        
        await uws.ws.send_text(json.dumps({
            "tag": "connection_list",
            "body": {
                "connections": connections_info,
                "total": len(connections_info)
            }
        }))
        
    elif action == "disconnect_session":
        # 断开特定会话
        target_session_id = body.get("session_id")
        if target_session_id and uws.username in active_connections and target_session_id in active_connections[uws.username]:
            target_ws = active_connections[uws.username][target_session_id]
            
            # 通知目标会话即将断开
            await target_ws.ws.send_text(json.dumps({
                "tag": "session_disconnected",
                "body": {
                    "reason": "被用户从其他会话断开",
                    "session_id": target_session_id
                }
            }))
            
            # 清理目标会话
            await target_ws.cleanup()
            
            # 通知当前会话断开成功
            await uws.ws.send_text(json.dumps({
                "tag": "operation_result",
                "body": {
                    "success": True,
                    "message": f"成功断开会话 {target_session_id}",
                    "action": action
                }
            }))
        else:
            await uws.ws.send_text(json.dumps({
                "tag": "operation_result",
                "body": {
                    "success": False,
                    "message": "找不到指定的会话",
                    "action": action
                }
            }))
            
    elif action == "disconnect_other_sessions":
        # 断开除当前会话外的所有会话
        disconnected_count = 0
        if uws.username in active_connections:
            sessions_to_disconnect = []
            
            # 收集所有要断开的会话
            for session_id, session_ws in active_connections[uws.username].items():
                if session_id != uws.session_id:
                    sessions_to_disconnect.append(session_ws)
            
            # 断开所有其他会话
            for session_ws in sessions_to_disconnect:
                # 通知会话即将断开
                try:
                    await session_ws.ws.send_text(json.dumps({
                        "tag": "session_disconnected",
                        "body": {
                            "reason": "用户在新位置登录，此会话已断开",
                            "session_id": session_ws.session_id
                        }
                    }))
                except:
                    pass
                
                # 清理会话
                await session_ws.cleanup()
                disconnected_count += 1
            
            # 通知当前会话操作结果
            await uws.ws.send_text(json.dumps({
                "tag": "operation_result",
                "body": {
                    "success": True,
                    "message": f"成功断开 {disconnected_count} 个其他会话",
                    "action": action,
                    "disconnected_count": disconnected_count
                }
            }))
    else:
        await uws.ws.send_text(json.dumps({
            "tag": "error",
            "body": {
                "message": f"未知的连接管理操作: {action}"
            }
        }))


@account_router.websocket("/api/account_websocket")
async def websocket_endpoint(websocket: WebSocket):
    """
    WebSocket 端点，用于接收日志信息和处理客户端发送的消息。
    支持同一用户的多个WebSocket连接（如iframe场景）
    """
    user_ws = None
    try:
        await verfiy_by_request(websocket)
        
        # 检查用户连接数限制
        current_connections = len(active_connections.get(websocket.username, {}))
        if current_connections >= MAX_CONNECTIONS_PER_USER:
            await websocket.accept()
            await websocket.send_text(json.dumps({
                "tag": "connection_error",
                "body": {
                    "message": f"连接数已达上限 ({MAX_CONNECTIONS_PER_USER})",
                    "error_code": "MAX_CONNECTIONS_REACHED"
                }
            }))
            await websocket.close(code=1008, reason="连接数已达上限")
            print(f"Connection refused for {websocket.username}: max connections reached")
            return
        
        await websocket.accept()
        
        # 创建用户WebSocket实例
        user_ws = UserWebsocket(websocket, websocket.username)
        
        # 将WebSocket连接添加到活跃连接嵌套字典中
        if websocket.username not in active_connections:
            active_connections[websocket.username] = {}
        active_connections[websocket.username][user_ws.session_id] = user_ws
        
        print(f"{websocket.username} (session {user_ws.session_id}) connected to WebSocket. Total connections for user: {len(active_connections[websocket.username])}")

        # 使用try-finally确保即使出现异常也能正确清理
        try:
            # 发送会话信息给客户端
            await websocket.send_text(json.dumps({
                "tag": "session_info",
                "body": {
                    "username": websocket.username,
                    "session_id": user_ws.session_id,
                    "message": f"已连接，会话ID: {user_ws.session_id}"
                }
            }))
            
            await user_ws.wait_finish()
        finally:
            # 清理工作已在cleanup方法中完成
            pass
    except Exception as e:
        print(f"Error in WebSocket endpoint: {e}")
        # 尝试关闭连接并清理
        try:
            if user_ws is not None:
                await user_ws.cleanup()
            elif websocket.client_state == WebSocketState.CONNECTING or websocket.client_state == WebSocketState.CONNECTED:
                await websocket.close()
        except:
            pass

# 添加健康检查接口
@account_router.get("/api/websocket_health")
async def websocket_health_check(request: Request):
    """
    WebSocket连接健康检查接口，返回当前连接状态统计信息
    """
    await verfiy_by_request(request)
    
    # 收集连接统计信息
    total_users = len(active_connections)
    total_connections = 0
    user_connections = {}
    
    for username, sessions in active_connections.items():
        connection_count = len(sessions)
        total_connections += connection_count
        user_connections[username] = connection_count
    
    return {
        "status": "healthy",
        "total_users": total_users,
        "total_connections": total_connections,
        "max_connections_per_user": MAX_CONNECTIONS_PER_USER,
        "user_connections": user_connections
    }

# 检查账户目录是否存在，不存在则创建
if not os.path.exists(ACCOUNT_DIR):
    os.makedirs(ACCOUNT_DIR)

if not os.path.exists(os.path.join(ACCOUNT_DIR, DEFALUT_ADMIN,"profile.json")):
    create_user(DEFALUT_ADMIN,DEFALUT_ADMIN_PASSWORD,role=["Admin","SuperAdmin"])

