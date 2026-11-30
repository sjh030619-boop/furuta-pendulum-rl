"""진자 파손 감시(broken_watch.py)를 실기 기록으로 시험합니다. 모터도 키트도 쓰지 않습니다.

    python test_broken.py <실기 기록 폴더> [<폴더> ...]

기록은 run_policy.py / kit_server.py 가 남긴 CSV (열 t, speed_dps, a92_deg, pend_raw).
1) 정상: 기록 그대로 넣으면 한 번도 걸리면 안 됩니다 (진자 서기·밀기·흔들어 올리기 모두).
2) 파손 흉내: 실행 1/3 지점부터 진자 RAW 를 그 값으로 멈추고 +-1 카운트 잡음만 남깁니다. 그 뒤 팔이 크게 움직이면 걸려야 합니다.
   (실제로 부러지면 정책이 팔을 다르게 움직이므로 이것은 '팔이 움직였을 때 걸리나'만 봅니다. 부러진 뒤의 정책 동작은
   rev22_model/fea_arm_pendulum/broken_detect_sim.py 의 MuJoCo 시험.)
"""
import csv
import glob
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from broken_watch import BrokenWatch  # noqa: E402


def load(path):
    rows = []
    with open(path) as fh:
        for r in csv.DictReader(fh):
            try:
                rows.append((float(r["t"]), float(r["speed_dps"]), float(r["a92_deg"]), int(float(r["pend_raw"]))))
            except (KeyError, ValueError):
                continue
    return rows


def replay(rows, freeze_at=None, seed=0):
    """돌려주는 값: (감지 시각 또는 None, 이유, RAW 를 멈춘 뒤로 온전한 3 초 창에서 팔 순회전 최대 [도])."""
    rnd = random.Random(seed)
    w = BrokenWatch()
    frozen = None
    after = []
    turn3 = 0.0
    for i, (t, v, a, raw) in enumerate(rows):
        if freeze_at is not None and t >= freeze_at:
            if frozen is None:
                frozen = raw
            raw = (frozen + rnd.choice((-1, 0, 0, 0, 1))) % 4096
            after.append((t, a))
            while t - after[0][0] > 3.0:
                after.pop(0)
            if t - freeze_at >= 3.0:
                turn3 = max(turn3, abs(a - after[0][1]))
        if w.update(t, v, a, raw):
            return t, w.why, turn3
    return None, "", turn3


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    dirs = sys.argv[1:]
    if not dirs:
        print(__doc__)
        sys.exit(2)
    files = sorted(f for d in dirs for f in glob.glob(os.path.join(d, "*.csv")) if not f.endswith(("_fric.csv", "_settle.csv", "_zero.csv")))
    files = [f for f in files if load(f)]
    fp, n, caught, still, missed = 0, 0, [], 0, []
    for f in files:
        rows = load(f)
        if len(rows) < 100:
            continue
        n += 1
        t, why, _ = replay(rows)
        if t is not None:
            fp += 1
            print("오탐  %s  t=%.2f  %s" % (os.path.basename(f), t, why))
        tf = rows[len(rows) // 3][0]
        t, why, turn3 = replay(rows, freeze_at=tf, seed=n)
        if t is not None:
            caught.append(t - tf)
        elif turn3 < 30.0:
            still += 1
        else:
            missed.append((os.path.basename(f), round(turn3)))
    print("정상 기록 %d 개: 오탐 %d 회" % (n, fp))
    print("RAW 를 멈춘 기록 %d 개: 감지 %d 회 (멈춘 뒤 %.2f~%.2f s, 중앙 %.2f s), 멈춘 뒤 팔이 3 초에 30° 미만으로만 움직여 기준 아래 %d 회, 기준을 넘게 움직였는데 못 잡음 %d 회 %s" % (
        n, len(caught), min(caught) if caught else 0, max(caught) if caught else 0, sorted(caught)[len(caught) // 2] if caught else 0,
        still, len(missed), missed[:5]))
    ok = fp == 0 and not missed
    print("통과" if ok else "실패")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
