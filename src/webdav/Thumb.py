from PIL import Image
import io
import mimetypes
import os
import hashlib
import subprocess
import shutil
import email.utils
import threading
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
import Resource
import src.config as config
from src.webdav.FolderThumb import (
    FOLDER_THUMB_VERSION,
    build_folder_thumbnail,
)


def get_cache_path(full_path, size, variant=''):
    """
    生成缓存文件路径

    Args:
        full_path: 文件的完整路径
        size: 缩略图尺寸
        variant: 可选的缓存变体（例如照片墙的 flat 占位策略）

    Returns:
        str: 缓存文件的完整路径
    """
    # 缓存目录
    cache_dir = os.path.join(Resource.get_executable_path(), 'cache', f"thumb{size}")

    # 确保缓存目录存在
    os.makedirs(cache_dir, exist_ok=True)

    # 生成缓存文件名
    file_hash = hashlib.md5(full_path.encode('utf-8')).hexdigest()
    suffix = f"_{variant}" if variant else ""
    cache_filename = f"{file_hash}{suffix}.png"
    cache_path = os.path.join(cache_dir, cache_filename)

    return cache_path

def get_cache(full_path, size, variant=''):
    """
    从缓存中获取数据

    Args:
        full_path: 原始文件的完整路径
        cache_path: 缓存文件的路径
        variant: 可选的缓存变体

    Returns:
        io.BytesIO or None: 如果缓存有效则返回包含缓存数据的BytesIO对象，否则返回None
    """
    cache_path = get_cache_path(full_path, size, variant)
    # 检查缓存是否存在且有效
    if os.path.exists(cache_path):
        # 空缓存通常是之前生成失败留下的，忽略并重新生成
        if os.path.getsize(cache_path) <= 0:
            return None
        # 检查原始文件的修改时间是否早于缓存文件
        if os.path.getmtime(full_path) <= os.path.getmtime(cache_path):
            try:
                # 从缓存读取数据
                with open(cache_path, 'rb') as f:
                    data = io.BytesIO(f.read())
                data.seek(0)
                return data
            except Exception:
                # 缓存文件读取失败
                pass
    return None

def save_cache(full_path, size, data, variant=''):
    """
    保存数据到缓存

    Args:
        full_path: 原始文件的完整路径
        cache_path: 缓存文件的路径
        data: 要保存的数据，可以是io.BytesIO对象或bytes
        variant: 可选的缓存变体
    """
    # 获取缓存路径
    cache_path = get_cache_path(full_path, size, variant)
    try:
        # 如果data是BytesIO对象，获取其值
        if isinstance(data, io.BytesIO):
            content = data.getvalue()
        else:
            content = data
            
        # 保存到缓存
        with open(cache_path, 'wb') as f:
            f.write(content)
        # 更新缓存文件的修改时间，使其与原始文件一致
        os.utime(cache_path, (os.path.getmtime(full_path), os.path.getmtime(full_path)))
    except Exception:
        # 缓存保存失败，静默处理
        pass
def remove_cache(full_path):
    """
    删除对应所有尺寸缓存文件（含 flat 等变体）

    Args:
        full_path: 原始文件的完整路径
    """
    cache_dir = os.path.join(Resource.get_executable_path(), 'cache')
    file_hash = hashlib.md5(full_path.encode('utf-8')).hexdigest()
    for size_dir in os.listdir(cache_dir):
        if size_dir.startswith("thumb"):
            try:
                dir_path = os.path.join(cache_dir, size_dir)
                for name in os.listdir(dir_path):
                    if name == f"{file_hash}.png" or name.startswith(f"{file_hash}_"):
                        os.remove(os.path.join(dir_path, name))
            except Exception:
                pass
def getImageThumb(full_path, size=128):
    """
    生成图片文件的缩略图
    
    Args:
        full_path: 图片文件的完整路径
        size: 缩略图的尺寸，默认为128x128
        
    Returns:
        io.BytesIO: 包含缩略图的字节流
        
    Raises:
        Exception: 如果文件不是图片或无法生成缩略图
    """
    # 检查文件是否存在
    if not os.path.exists(full_path):
        raise Exception(f"File not found: {full_path}")
    
    
    # 尝试从缓存获取
    cached_data = get_cache(full_path, size)
    if cached_data:
        return cached_data
    
    # 生成缩略图
    try:
        img = Image.open(full_path)
        # 生成缩略图
        img.thumbnail((size, size))
        img_byte_arr = io.BytesIO()
        img_format = 'PNG'
        img.save(img_byte_arr, format=img_format)
        img_byte_arr.seek(0)
    except Exception as e:
        raise Exception(f"Failed to generate image thumbnail: {str(e)}")
    
    # 保存到缓存
    save_cache(full_path, size, img_byte_arr)
    
    # 重置文件指针
    img_byte_arr.seek(0)
    
    return img_byte_arr

def _resolve_executable(path):
    """把相对工具路径解析成绝对路径，兼容 Windows CreateProcess 不接受正斜杠相对路径的问题。"""
    if os.path.exists(path):
        return os.path.abspath(path)
    if not os.path.isabs(path):
        candidate = os.path.join(Resource.get_executable_path(), path)
        if os.path.exists(candidate):
            return os.path.abspath(candidate)
    return path


def getVideoThumb(full_path, size=128):
    """
    生成视频文件的缩略图
    
    Args:
        full_path: 视频文件的完整路径
        size: 缩略图的尺寸，默认为128x128
        
    Returns:
        io.BytesIO: 包含缩略图的字节流
        
    Raises:
        Exception: 如果文件不是视频或无法生成缩略图
    """
    # 检查文件是否存在
    if not os.path.exists(full_path):
        raise Exception(f"File not found: {full_path}")
    
    
    # 尝试从缓存获取
    cached_data = get_cache(full_path, size)
    if cached_data:
        return cached_data
    
    # 生成缩略图 - 合并了extract_frame_from_video的功能
    try:
        # 获取FFmpeg配置
        ffmpeg_config = config.PythonConfig(f"config/ffmpeg_server.py", default_config={
            "path": 'ffmpeg/bin/ffmpeg.exe',
            "ffprobe": 'ffmpeg/bin/ffprobe.exe',
            "thumb_pos" : 0.3,
        })
        
        ffmpeg_path = _resolve_executable(ffmpeg_config.get('path', 'ffmpeg'))

        # 确保FFmpeg存在
        if not os.path.exists(ffmpeg_path) and not shutil.which(ffmpeg_path):
            # 如果配置的路径不存在，尝试使用系统PATH中的ffmpeg
            ffmpeg_path = 'ffmpeg'
            if not shutil.which(ffmpeg_path):
                raise Exception("FFmpeg not found. Please install FFmpeg or configure its path.")
        ffprobe_path = _resolve_executable(ffmpeg_config.get('ffprobe', 'ffprobe'))
        #确保ffprobe存在
        if not os.path.exists(ffprobe_path) and not shutil.which(ffprobe_path):
            # 如果配置的路径不存在，尝试使用系统PATH中的ffprobe
            ffprobe_path = 'ffprobe'
            if not shutil.which(ffprobe_path):
                raise Exception("FFprobe not found. Please install FFprobe or configure its path.")
                
        # 创建临时内存缓冲区
        img_byte_arr = io.BytesIO()
        
        # 构建FFmpeg命令：提取视频中间帧并调整大小
        # 1. 首先获取视频时长
        duration_cmd = [
            ffprobe_path,
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1', full_path
        ]
        
        # 获取视频时长
        duration_process = subprocess.Popen(
            duration_cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE
        )
        duration_output, _ = duration_process.communicate()
        
        # 计算中间时间点（尝试从视频中间提取帧）
        try:
            duration = float(duration_output.strip())
            # 使用视频中间位置或至少1秒的位置
            seek_time = max(1.0, duration * ffmpeg_config.get('thumb_pos', 0.3))
        except:
            # 如果无法获取时长，默认从1秒位置开始
            seek_time = 1.0
        
        # 构建提取帧的命令
        cmd = [
            ffmpeg_path,
            '-ss', str(seek_time),  # 从视频中间位置开始
            '-i', full_path,
            '-vf', f'scale={size}:-1:force_original_aspect_ratio=decrease',
            '-vframes', '1',  # 只提取一帧
            '-f', 'image2pipe',  # 输出到管道
            '-c:v', 'png',  # 使用PNG格式
            '-'
        ]
        
        # 执行FFmpeg命令
        process = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE
        )
        
        # 读取输出到内存缓冲区
        output, error = process.communicate()
        
        # returncode == 4294967274 是Windows系统中-20的无符号整数表示，通常表示进程被强制终止
        # 可能的原因：权限不足、文件被占用、路径访问受限等
        # 短视频/seek 超出时长时 ffmpeg 可能返回 0 但没有任何帧，也要走简单命令重试。
        if process.returncode != 0 or not output:
            error_msg = error.decode('utf-8', errors='ignore')
            print(f"FFmpeg error: {error_msg[-500:]}")
            raise Exception(f"FFmpeg error: {error_msg or 'empty output'}")
        
        # 将输出写入BytesIO
        img_byte_arr.write(output)
        img_byte_arr.seek(0)
        
        
    except Exception as e:
        # 如果FFmpeg命令失败，尝试使用更简单的命令
        try:
            # 尝试一个更简单的命令，不使用精确的时间点
            simple_cmd = [
                ffmpeg_path,
                '-i', full_path,
                '-vf', f'scale={size}:-1:force_original_aspect_ratio=decrease',
                '-vframes', '1',
                '-f', 'image2pipe',
                '-c:v', 'png',
                '-'
            ]
            
            process = subprocess.Popen(
                simple_cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE
            )
            
            output, error = process.communicate()

            if process.returncode != 0 or not output:
                raise Exception(
                    f"Simple FFmpeg command failed: "
                    f"{error.decode('utf-8', errors='ignore') or 'empty output'}"
                )
            
            img_byte_arr = io.BytesIO()
            img_byte_arr.write(output)
            img_byte_arr.seek(0)
            
        except Exception as e2:
            # 如果两次尝试都失败，抛出更详细的错误
            raise Exception(f"Failed to extract frame from video: {str(e)}\nSimple method also failed: {str(e2)}")
    
    # 保存到缓存
    save_cache(full_path, size, img_byte_arr)
    
    # 重置文件指针
    img_byte_arr.seek(0)
    
    return img_byte_arr

_FOLDER_THUMB_LOCKS = [threading.RLock() for _ in range(32)]


def _folder_thumb_variant():
    return FOLDER_THUMB_VERSION


def _empty_marker_variant():
    return f"{FOLDER_THUMB_VERSION}_empty"


def _folder_lock(full_path, size):
    digest = hashlib.md5(f"{os.path.abspath(full_path)}|{size}".encode("utf-8", "ignore")).digest()
    return _FOLDER_THUMB_LOCKS[int.from_bytes(digest[:4], "big") % len(_FOLDER_THUMB_LOCKS)]


def _load_cached_folder_image(data):
    try:
        with Image.open(data) as opened:
            opened.load()
            return opened.convert("RGB")
    except Exception:
        return None


def _load_cached_child_image(child_path, size):
    """只读取子目录已有缓存，不触发生成。"""
    sizes = []
    for value in (size, 256, 128, 512, 64):
        try:
            value = max(32, min(1024, int(value)))
        except (TypeError, ValueError):
            continue
        if value not in sizes:
            sizes.append(value)
    variant = _folder_thumb_variant()
    for candidate_size in sizes:
        try:
            data = get_cache(child_path, candidate_size, variant)
        except Exception:
            data = None
        if not data:
            continue
        image = _load_cached_folder_image(data)
        if image is not None:
            return image
    return None


def _resolve_folder_thumb_image(full_path, size=128, shallow=False):
    """带缓存地解析目录缩略图，返回 PIL.Image 或 None。"""
    if not os.path.isdir(full_path):
        return None
    try:
        size = max(32, min(1024, int(size)))
    except (TypeError, ValueError):
        size = 128

    variant = _folder_thumb_variant()
    empty_marker = get_cache_path(full_path, size, _empty_marker_variant())

    with _folder_lock(full_path, size):
        cached_data = get_cache(full_path, size, variant)
        if cached_data:
            image = _load_cached_folder_image(cached_data)
            if image is not None:
                return image

        # 没有可用内容时使用负缓存，避免每次列表刷新都重复扫描；目录 mtime 变化后自动失效。
        try:
            if (
                os.path.exists(empty_marker)
                and os.path.getmtime(full_path) < os.path.getmtime(empty_marker)
            ):
                return None
        except OSError:
            pass

        deferred = []
        image = build_folder_thumbnail(
            full_path,
            size,
            shallow=shallow,
            load_cached_child=_load_cached_child_image,
            deferred=deferred,
        )

        if image is None:
            # 只有未缓存的视频时暂不写负缓存，等视频缩略图缓存出现后还能自动补上。
            if not deferred:
                try:
                    with open(empty_marker, "wb"):
                        pass
                except OSError:
                    pass
            return None

        try:
            if os.path.exists(empty_marker):
                os.remove(empty_marker)
        except OSError:
            pass

        output = io.BytesIO()
        image.save(output, format="PNG")
        output.seek(0)
        save_cache(full_path, size, output, variant)
        return image


def getFloderThumb(full_path, size=128, shallow=False):
    """生成目录缩略图 PNG；没有可用预览内容时返回 404。"""
    if not os.path.exists(full_path) or not os.path.isdir(full_path):
        raise Exception(f"Path not found or not a directory: {full_path}")

    image = _resolve_folder_thumb_image(full_path, size, shallow)
    if image is None:
        raise HTTPException(status_code=404, detail="No folder thumbnail")

    output = io.BytesIO()
    image.save(output, format="PNG")
    output.seek(0)
    return output


def thumb_etag(full_path, size):
    stat = os.stat(full_path)
    return f'"{int(stat.st_mtime)}-{stat.st_size}-{size}"'


def thumb_headers(full_path, size, content_length):
    """缩略图响应头：浏览器可按 ETag/Last-Modified 缓存，避免每次重新请求。"""
    try:
        stat = os.stat(full_path)
    except OSError:
        return {"Content-Length": str(content_length)}
    return {
        "Content-Length": str(content_length),
        "ETag": f'"{int(stat.st_mtime)}-{stat.st_size}-{size}"',
        "Last-Modified": email.utils.formatdate(stat.st_mtime, usegmt=True),
        "Cache-Control": "private, max-age=86400",
    }


def ResponseThumb(full_path, size=128,mimetype=None,folder_shallow=False):
    """
    生成并返回图片、视频或文件夹的缩略图，带有缓存功能

    Args:
        full_path: 文件的完整路径
        size: 缩略图的尺寸，默认为128x128
        mimetype: 文件的MIME类型，如果为None则自动检测
        folder_shallow: 兼容旧客户端参数；目录预览统一使用有界扫描策略

    Returns:
        StreamingResponse: 包含缩略图的响应

    Raises:
        HTTPException: 如果文件不是支持的类型或者无法生成缩略图
    """
    # 检查是否是文件夹
    if os.path.isdir(full_path):
        try:
            img_byte_arr = getFloderThumb(full_path, size, shallow=folder_shallow)
            return StreamingResponse(
                img_byte_arr,
                media_type=f"image/png",
                headers=thumb_headers(full_path, size, len(img_byte_arr.getvalue())),
            )
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(status_code=300, detail=f"Failed to generate folder thumbnail: {str(e)}")
    
    if mimetype is None:   
        mimetype, _ = mimetypes.guess_type(full_path)
    
    # 根据文件类型生成缩略图
    try:
        if mimetype and mimetype.startswith('image/'):
            # 调用图片缩略图生成函数
            img_byte_arr = getImageThumb(full_path, size)
        elif mimetype and mimetype.startswith('video/'):
            # 调用视频缩略图生成函数
            img_byte_arr = getVideoThumb(full_path, size)
        else:
            # 其他文件类型，返回空响应
            raise HTTPException(status_code=400, detail="Unsupported file type")
    except Exception as e:
        # 生成缩略图失败
        raise HTTPException(status_code=500, detail=f"Failed to generate thumbnail: {str(e)}")
    
    return StreamingResponse(
        img_byte_arr,
        media_type=f"image/png",
        headers=thumb_headers(full_path, size, len(img_byte_arr.getvalue())),
    )
