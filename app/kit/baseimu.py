"""받침 IMU(MPU6500/MPU9250, I2C 0x68) 감시: 실행 중 받침이 기울거나 밀리거나 들리면 모터를 멈추게 하는 용도.

2026-11-28 추가 (PC 의 Claude Code, 사용자 요청). run_policy.py 가 씁니다.
- 시작할 때 0.5 s 평균 가속도 벡터를 기준으로 잡고, 매 주기 가속도(6바이트)를 읽어 기준과의 차이를 봅니다.
- 차이 = |a - a0| / |a0| 를 도(deg)로 바꾼 값. 받침이 1° 기울면 약 1, 옆으로 0.017 g 로 밀려도 약 1, 들어 올려도 커집니다.
- 절대 기울기는 보지 않습니다(이 칩은 보정 전 치우침이 1° 넘고 예열 동안 0.8° 흐름). 시작 때와 달라진 것만 봅니다.
- 진동이 섞이지 않게 칩의 가속도 저역 필터를 5 Hz 로 바꿉니다(레지스터 0x1D = 6). close() 에서 원래 값으로 되돌립니다.
- stop_deg 를 hold_s 동안 계속 넘으면 tripped = True. stop_deg 가 0 이하이면 기록만 하고 멈추지 않습니다.
- 읽기 오류가 max_err 번 이어져도 tripped (reason 에 이유).
- 2026-11-30: 원시 가속도에 최근 3개 중앙값(축마다)을 씌운 뒤 필터에 넣습니다. 한 표본만 튄 값은 걸러지고,
  실제로 받침이 움직이면 두 표본(약 0.04 s) 뒤부터 그대로 보입니다. 정지 기준(stop_deg, hold_s)은 그대로.
  중앙값과 5° 넘게 다른 표본 수를 spikes 로 셉니다(11-30 실기에서 한 표본 튐으로 받침 정지가 났음).
- 2026-11-30: 읽기가 I2C 오류면 1 ms 뒤 한 번 더 읽습니다(retries 로 셈). 그래도 실패하면 지금처럼 오류로 셉니다.
"""
import math
import time

ADDR = 0x68
REG_ACCEL_CFG, REG_ACCEL_CFG2, REG_ACCEL, REG_PWR1, REG_WHO = 0x1C, 0x1D, 0x3B, 0x6B, 0x75
KNOWN = {0x70: "MPU6500", 0x71: "MPU9250", 0x73: "MPU9255", 0x68: "MPU6050"}


class BaseImu:
    def __init__(self, bus, stop_deg=2.0, hold_s=0.10, tau_s=0.10, dt=0.02, max_err=10):
        self.bus = bus
        who = bus.read_byte_data(ADDR, REG_WHO)
        if who not in KNOWN:
            raise RuntimeError("IMU 응답이 예상과 다름 (WHO_AM_I 0x%02X)" % who)
        self.name = KNOWN[who]
        if bus.read_byte_data(ADDR, REG_PWR1) & 0x40:
            bus.write_byte_data(ADDR, REG_PWR1, 0x01)
            time.sleep(0.05)
        self.prev_cfg2 = bus.read_byte_data(ADDR, REG_ACCEL_CFG2)
        bus.write_byte_data(ADDR, REG_ACCEL_CFG2, 0x06)
        time.sleep(0.4)
        self.stop_deg, self.hold_s, self.max_err = stop_deg, hold_s, max_err
        self.k = dt / (tau_s + dt)
        self.a0 = None
        self.f = None
        self.over_since = None
        self.err = 0
        self.dev = 0.0
        self.max_dev = 0.0
        self.tripped = False
        self.reason = ""
        self.hist = []
        self.spikes = 0

    def read(self):
        try:
            d = self.bus.read_i2c_block_data(ADDR, REG_ACCEL, 6)
        except OSError:
            self.retries = getattr(self, "retries", 0) + 1
            time.sleep(0.001)
            d = self.bus.read_i2c_block_data(ADDR, REG_ACCEL, 6)
        return [int.from_bytes(bytes(d[k:k + 2]), "big", signed=True) for k in (0, 2, 4)]

    def baseline(self, n=50, dt=0.01):
        v = []
        for _ in range(n):
            v.append(self.read())
            time.sleep(dt)
        self.a0 = [sum(q[i] for q in v) / n for i in range(3)]
        self.n0 = math.sqrt(sum(c * c for c in self.a0))
        if self.n0 < 1000:
            raise RuntimeError("IMU 가속도 값이 비정상 (크기 %.0f)" % self.n0)
        self.f = list(self.a0)
        self.hist = [list(self.a0), list(self.a0)]
        spread = max(math.degrees(math.sqrt(sum((q[i] - self.a0[i]) ** 2 for i in range(3))) / self.n0) for q in v)
        return dict(a0=[round(c) for c in self.a0], norm=round(self.n0), spread_deg=round(spread, 3))

    def update(self, now=None):
        now = time.time() if now is None else now
        try:
            v = self.read()
            self.err = 0
        except OSError as e:
            self.err += 1
            if self.err >= self.max_err:
                self.tripped, self.reason = True, "IMU 읽기 오류 %d번 연속 (%s)" % (self.err, e)
            return self.dev
        self.hist = (self.hist + [v])[-3:]
        m = [sorted(h[i] for h in self.hist)[len(self.hist) // 2] for i in range(3)]
        if math.degrees(math.sqrt(sum((v[i] - m[i]) ** 2 for i in range(3))) / self.n0) > 5.0:
            self.spikes += 1
        self.f = [self.f[i] + self.k * (m[i] - self.f[i]) for i in range(3)]
        self.dev = math.degrees(math.sqrt(sum((self.f[i] - self.a0[i]) ** 2 for i in range(3))) / self.n0)
        self.max_dev = max(self.max_dev, self.dev)
        if self.stop_deg > 0 and self.dev > self.stop_deg:
            if self.over_since is None:
                self.over_since = now
            elif now - self.over_since >= self.hold_s:
                self.tripped, self.reason = True, "받침이 움직임: IMU 변화 %.2f° > %.2f° (%.2f s 이상)" % (self.dev, self.stop_deg, self.hold_s)
        else:
            self.over_since = None
        return self.dev

    def close(self):
        try:
            self.bus.write_byte_data(ADDR, REG_ACCEL_CFG2, self.prev_cfg2)
        except Exception:
            pass
