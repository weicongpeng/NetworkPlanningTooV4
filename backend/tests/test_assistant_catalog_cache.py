"""catalog 缓存与元数据化提速：入库后从元数据读、指纹变化失效、不全表扫。"""
import pytest

CSV = (
    "小区名称,统计时间,RRC异常释放次数,RRC连接建立成功次数,掉线率(%)\n"
    "A1,2026-08-01,2,100,2.0\n"
    "A2,2026-08-01,4,100,4.0\n"
)


class FakeUser:
    def __init__(self, city="河源", operator="移动", uid=1):
        self.id = uid
        self.city = city
        self.operator = operator
        self.is_admin = False


@pytest.fixture()
def env(assistant_db):
    from app.models.database import User
    db = assistant_db["session"]()
    db.add(User(id=1, username="tester", password_hash="x", city="河源",
                operator="移动", can_assistant=True))
    db.commit()
    db.close()
    from app.services.assistant import catalog
    catalog.invalidate_cache()
    return assistant_db


def _ingest(env, name="m.csv"):
    from app.services.assistant import ingest_service
    p = env["tmp"] / name
    p.write_text(CSV, encoding="utf-8")
    return ingest_service.ingest_file(str(p), name, 1, "河源", "移动")


def test_catalog_reads_metadata_cell_count(env):
    from app.services.assistant import catalog
    _ingest(env)
    cat = catalog.build_catalog(FakeUser())
    assert cat["metrics"]["row_count"] == 6  # 2 行 × 3 指标
    assert cat["metrics"]["cell_count"] == 2  # 来自元数据，非全表 COUNT(DISTINCT)


def test_catalog_cache_hit_and_invalidate(env):
    from app.services.assistant import catalog
    _ingest(env)
    user = FakeUser()
    c1 = catalog.build_catalog(user)
    c2 = catalog.build_catalog(user)
    assert c1 is c2  # 缓存命中返回同一对象
    catalog.invalidate_cache()
    c3 = catalog.build_catalog(user)
    assert c3 is not c1


def test_catalog_fingerprint_changes_on_new_dataset(env):
    from app.services.assistant import catalog
    _ingest(env, "m1.csv")
    user = FakeUser()
    c1 = catalog.build_catalog(user)
    _ingest(env, "m2.csv")  # 新数据集 → 指纹变 → 缓存失效
    c2 = catalog.build_catalog(user)
    assert c2["metrics"]["row_count"] == c1["metrics"]["row_count"] * 2


def test_available_metric_ids_from_metadata(env):
    from app.services.assistant import catalog
    _ingest(env)
    ids = catalog.available_metric_ids(FakeUser())
    assert "call_drop_rate" in ids
    assert "rrc_abnormal_release_times" in ids
