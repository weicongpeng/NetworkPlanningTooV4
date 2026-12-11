"""
API v1 路由
"""

from fastapi import APIRouter
from app.api.v1.endpoints import license, data, pci, neighbor, tac, pci_check, neighbor_check, map, geo_data, system, auth, admin_users, user_settings, websocket, app_versions, layer, distance_match, site_spacing, assistant, attribute_join, buffer, desktop_licenses, desktop_cloud, desktop_local, desktop_releases, table_merge, im

api_router = APIRouter()

# 注册各模块路由
api_router.include_router(license.router, prefix="/license", tags=["许可证管理"])
api_router.include_router(data.router, prefix="/data", tags=["数据管理"])
api_router.include_router(pci.router, prefix="/pci", tags=["PCI规划"])
api_router.include_router(neighbor.router, prefix="/neighbor", tags=["邻区规划"])
api_router.include_router(tac.router, prefix="/tac", tags=["TAC规划"])
api_router.include_router(pci_check.router, prefix="/pci-check", tags=["PCI核查"])
api_router.include_router(neighbor_check.router, prefix="/neighbor-check", tags=["邻区核查"])
api_router.include_router(map.router, prefix="/map", tags=["地图服务"])
api_router.include_router(geo_data.router, prefix="/data", tags=["地理化数据"])
api_router.include_router(system.router, prefix="/system", tags=["系统服务"])
api_router.include_router(auth.router, prefix="/auth", tags=["认证管理"])
api_router.include_router(user_settings.router, prefix="/user", tags=["用户设置"])
api_router.include_router(admin_users.router, prefix="/admin/users", tags=["用户管理"])
api_router.include_router(websocket.router, tags=["WebSocket实时通信"])
api_router.include_router(app_versions.router, prefix="/app-versions", tags=["APP版本管理"])
api_router.include_router(layer.router, prefix="/layer", tags=["图层制作"])
api_router.include_router(distance_match.router, prefix="/distance-match", tags=["批量距离匹配"])
api_router.include_router(site_spacing.router, prefix="/site-spacing", tags=["站间距计算"])
api_router.include_router(assistant.router, prefix="/assistant", tags=["网优助手"])
api_router.include_router(attribute_join.router, prefix="/attribute-join", tags=["条件选择"])
api_router.include_router(buffer.router, prefix="/buffer", tags=["绘制缓冲区"])
api_router.include_router(desktop_licenses.router, prefix="/desktop-licenses", tags=["桌面授权管理"])
api_router.include_router(desktop_cloud.router, prefix="/desktop-cloud", tags=["桌面客户端在线接口"])
api_router.include_router(desktop_local.router, prefix="/desktop", tags=["桌面客户端本地接口"])
api_router.include_router(desktop_releases.router, prefix="/desktop-releases", tags=["桌面版版本管理"])
api_router.include_router(table_merge.router, prefix="/table-merge", tags=["表格合并"])
# 协作沟通不能挂 reject_desktop_mode：桌面共享模式需要本机端点接收后转发到线上 relay
api_router.include_router(im.router, prefix="/im", tags=["协作沟通"])
