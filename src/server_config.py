from fastapi import APIRouter, FastAPI
import uvicorn
from fastapi.middleware.cors import CORSMiddleware
import os
import multiprocessing
import time
import src.config as config
import Resource
from typing import Any


server_config = config.PythonConfig("config/server_config.py",default_config={
    "log_level" : 1,   #日志级别，数字越大,日志越详细，默认1
})





