# 这是 launcher.py 的配置文件
# path/cwd 支持相对路径，相对于 launcher.exe（项目根目录）解析，不要写死盘符
# path 以 .py 结尾时，启动器会用项目 .venv 里的 python 执行该脚本
config = {'DragonServer8900': {'name': 'DragonServer8900', 'path': 'main.py', 'args': '--port 8900 --ssl', 'cwd': '', 'startup_with_windows': True}, 'DragonServer8800': {'name': 'DragonServer8800', 'path': 'main.py', 'args': '--port 8800', 'cwd': '', 'startup_with_windows': True}, 'DragonServer8901': {'name': 'DragonServer8901', 'path': 'main.py', 'args': '--port 8901 --ssl', 'cwd': '', 'startup_with_windows': True}, 'DragonServer8801': {'name': 'DragonServer8801', 'path': 'main.py', 'args': '--port 8801', 'cwd': '', 'startup_with_windows': True}}
