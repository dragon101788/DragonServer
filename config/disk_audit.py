# 这是 disk_audit.py 的配置文件
# 磁盘操作日志：按级别设置保留天数；record_downloads 控制是否记录下载/读取（低级别，10 分钟内合并）。
config = {
    "retention_days": {
        "critical": 365,
        "high": 180,
        "medium": 90,
        "low": 30,
    },
    "record_downloads": True,
}
