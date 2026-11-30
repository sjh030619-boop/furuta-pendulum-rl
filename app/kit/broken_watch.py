"""진자 파손 감시: 모터(팔)는 움직이는데 진자 엔코더(AS5600) 값이 거의 안 바뀌면 멈춥니다.

진자는 일부러 약하게 둔 곳(축 팔의 바깥 베어링 밖 Ø8 목)에서 부러지게 되어 있습니다(볼을 팔 방향으로 약 6~13 N,
rev22_model/fea_arm_pendulum/report). 부러지면 자석이 붙은 축 토막만 베어링 안에 남아 팔과 같이 돌고,
엔코더는 '움직이지 않는 진자'를 읽습니다. 그러면 정책은 진자를 세우려고 팔을 흔들거나 한쪽으로 돌립니다.
엔코더 값이 멈춘 경우(I2C 가 같은 값만 돌려줌)도 같은 방법으로 걸립니다.

아래 셋 중 하나라도 맞으면 True (진자 RAW 폭 = 창 안의 최대 - 최소, 4096 카운트 = 1 바퀴)
  1) 흔듦: 최근 0.5 초 동안 팔 속도 변화(최대 - 최소) >= 200 dps 인데 진자 RAW 폭 <= 3 카운트
  2) 돌림: 최근 1.0 초 동안 팔 순회전 >= 120 도인데 진자 RAW 폭 <= 3 카운트
  3) 흐름: 최근 3.0 초 동안 팔 순회전 >= 30 도인데 진자 RAW 폭 <= 3 카운트

기준 (2026-11-30). 실기 기록 76회: rev22 47회(2026-11-29 공통 시험, 진자 서기·밀기·60초 포함) + rev11 29회(2026-11-18~24).
- 정지 상태 엔코더 잡음: 최대 - 최소 1 카운트.
- 정상 진자의 가장 작은 RAW 폭: 1) 21 카운트 (구간 6,460 개) 2) 28 카운트 (1 초 90 도 이상, 1,011 개) 3) 8 카운트 (38,153 개).
- 팔이 움직이기만 하는 것으로는 안 됩니다: 진자를 세워 둔 동안 팔이 1 초에 최대 70 도 흘러가도 진자 RAW 폭은 4~6 카운트입니다.
- 시험: test_broken.py (실기 기록 다시 넣기), rev22_model/fea_arm_pendulum/broken_detect_sim.py (MuJoCo 에서 진자를 부러뜨림).
"""
import collections

BROKEN_COUNTS = 3
RULES = (
    ("shake", 0.5, "dv", 200.0),
    ("turn", 1.0, "turn", 120.0),
    ("drift", 3.0, "turn", 30.0),
)


class BrokenWatch:
    """update(t, 팔 속도 dps, 팔 각도 도, 진자 RAW 0~4095) 가 True 이면 진자가 부러졌거나 엔코더 값이 멈춘 것으로 봅니다.
    True 일 때 why 에 어느 규칙인지와 값이 들어갑니다."""

    def __init__(self, rules=RULES, counts=BROKEN_COUNTS):
        self.rules = rules
        self.counts = counts
        self.keep = max(r[1] for r in rules)
        self.hist = collections.deque()
        self.why = ""

    @staticmethod
    def _span(seg):
        r0 = seg[0][3]
        d = [((h[3] - r0 + 2048) % 4096) - 2048 for h in seg]
        return max(d) - min(d)

    def update(self, t, speed_dps, arm_deg, raw):
        if raw is None or speed_dps is None or arm_deg is None:
            return False
        self.hist.append((t, float(speed_dps), float(arm_deg), int(raw)))
        while self.hist and t - self.hist[0][0] > self.keep:
            self.hist.popleft()
        for name, window, kind, limit in self.rules:
            seg = [h for h in self.hist if t - h[0] <= window]
            if not seg or t - seg[0][0] < 0.9 * window:
                continue
            if kind == "dv":
                v = [h[1] for h in seg]
                amount = max(v) - min(v)
            else:
                amount = abs(seg[-1][2] - seg[0][2])
            if amount < limit:
                continue
            span = self._span(seg)
            if span <= self.counts:
                unit = "dps speed change" if kind == "dv" else "deg arm turn"
                self.why = "%s: %.0f %s in %.1f s, pendulum raw span %d" % (name, amount, unit, window, span)
                return True
        return False
