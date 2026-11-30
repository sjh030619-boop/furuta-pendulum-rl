"""I2C 읽기 재시도 시험.  python test_retry.py [kit 폴더, 기본: 이 파일 폴더]"""
import os, sys
sys.path.insert(0, sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.abspath(__file__)))
import kit_server, baseimu
ok = True
def check(name, cond):
    global ok
    print(("통과 " if cond else "실패 ") + name); ok = ok and cond

def reader(seq):
    seq = list(seq)
    def once(pend):
        v = seq.pop(0)
        if isinstance(v, Exception): raise v
        return v
    return once
kit_server.I2C_RETRY["n"] = 0
f = kit_server.retry_raw(reader([OSError(121, "Remote I/O error"), 1234]))
check("한 번 실패하면 다시 읽어 값 돌려줌", f(None) == 1234 and kit_server.I2C_RETRY["n"] == 1)
f = kit_server.retry_raw(reader([OSError(121, "x"), OSError(121, "x")]))
try:
    f(None); check("두 번 실패하면 오류 그대로", False)
except OSError:
    check("두 번 실패하면 오류 그대로 (정지)", True)
f = kit_server.retry_raw(reader([5, 6]))
check("평소엔 한 번만 읽음", f(None) == 5 and f(None) == 6)

class Bus:
    def __init__(self, seq): self.seq = list(seq)
    def read_i2c_block_data(self, a, r, n):
        v = self.seq.pop(0)
        if isinstance(v, Exception): raise v
        return v
imu = baseimu.BaseImu.__new__(baseimu.BaseImu)
imu.bus = Bus([OSError(121, "x"), [0, 1, 0, 2, 0x3e, 0x80]])
check("IMU 한 번 실패하면 다시 읽음", imu.read() == [1, 2, 16000] and imu.retries == 1)
imu.bus = Bus([OSError(121, "x"), OSError(121, "x")])
try:
    imu.read(); check("IMU 두 번 실패하면 오류", False)
except OSError:
    check("IMU 두 번 실패하면 오류 (update 가 오류로 셈)", True)
print("전체", "통과" if ok else "실패")
