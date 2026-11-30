"""진자 튐 다시 읽기 + IMU 3개 중앙값 시험 (모터·센서 없이).  python test_glitch.py [kit 폴더, 기본: 이 파일 폴더]"""
import os, sys, math, types
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.abspath(__file__)))
import kit_server, baseimu

ok = True
def check(name, cond):
    global ok
    print(("통과 " if cond else "실패 ") + name)
    ok = ok and cond

cls = [c for c in vars(kit_server).values() if isinstance(c, type) and hasattr(c, "read_alpha")][0]

def run(raws, reads_per_step=None):
    seq = list(raws)
    rp = types.SimpleNamespace(CONFIG={"pend_speed_limit": 25.0}, wrap=lambda a: (a + math.pi) % (2 * math.pi) - math.pi,
                               pend_raw_now=lambda pend: seq.pop(0))
    srv = cls.__new__(cls)
    srv.rp, srv.session, srv.glitches = rp, types.SimpleNamespace(ZERO_UP_TRIM_DEG=0.0), []
    pend = types.SimpleNamespace(cfg={"alpha_sign": 1}, prev_a=None, prev_t=None, last_raw=None, last_zero=None)
    out, t = [], 0.0
    while seq:
        out.append(srv.read_alpha(pend, t, 0.0, lambda a92: 1000.0))
        t += 0.02
    return out, srv.glitches, pend

out, g, pend = run([1000, 1010, 3000, 1020, 1030])
check("한 표본 튐은 다시 읽은 값으로 바뀜 (튐 1개, 속도 한계 안)", len(g) == 1 and all(abs(ad) <= 25 for _, ad in out) and len(out) == 4)
check("튄 RAW 는 기록에 남지 않음 (last_raw = 1030)", pend.last_raw == 1030)
out, g, _ = run([1000, 3000, 3000, 3000])
check("다시 읽어도 넘으면 그대로 넘김 -> 정지 조건 유지", len(g) == 0 and abs(out[1][1]) > 25)
out, g, _ = run([1000, 1010, 1020, 1030])
check("평소에는 한 번씩만 읽음", len(out) == 4 and not g)
fast = [1000 + 300 * i for i in range(6)]
out, g, _ = run(fast)
check("실제로 빠르게 돌면(약 23 rad/s) 그대로", not g and abs(out[2][1] - 300 * 2 * math.pi / 4096 / 0.02) < 1e-6)

class Bus:
    def __init__(self, vals): self.vals = list(vals)
    def read_byte_data(self, a, r): return {0x75: 0x70, 0x6B: 0x01, 0x1D: 0x00}[r]
    def write_byte_data(self, a, r, v): pass
    def read_i2c_block_data(self, a, r, n):
        v = self.vals.pop(0) if self.vals else self.last
        self.last = v
        b = b"".join(int(x).to_bytes(2, "big", signed=True) for x in v)
        return list(b)

baseimu.time.sleep = lambda s: None
a0 = [-147, 318, 16103]
spike = [8000, 318, 12000]
tilt = [a0[0] + int(16103 * math.sin(math.radians(4))), 318, int(16103 * math.cos(math.radians(4)))]

def imu_run(vals, n):
    imu = baseimu.BaseImu(Bus([a0] * 50 + vals), stop_deg=2.0)
    imu.baseline(n=50, dt=0)
    devs = [imu.update(now=i * 0.02) for i in range(n)]
    return imu, devs

imu, devs = imu_run([a0] * 10 + [spike] + [a0] * 30, 41)
check("IMU 한 표본 튐은 걸러짐 (최대 %.3f°, 튐 %d)" % (max(devs), imu.spikes), max(devs) < 0.01 and not imu.tripped and imu.spikes == 1)
imu, devs = imu_run([a0] * 10 + [spike, spike] + [a0] * 30, 42)
check("IMU 두 표본 연속이면 그대로 보임 (최대 %.2f°)" % max(devs), max(devs) > 2)
imu, devs = imu_run([a0] * 10 + [tilt] * 40, 50)
check("받침이 실제로 4° 기울면 정지 (%s, 최대 %.2f°)" % (imu.tripped, max(devs)), imu.tripped)
print("전체", "통과" if ok else "실패")
