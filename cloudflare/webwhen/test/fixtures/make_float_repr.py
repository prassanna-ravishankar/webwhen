"""Record repr(float) for pyjson's pyFloatRepr test: writes float-repr.json as [float.hex(), repr]."""

import json
import random
import struct
from pathlib import Path

random.seed(3)
vals = [0.0, -0.0, 1.0, 0.1, 1e16, 1e15, 9999999999999998.0, 1e-4, 1e-5, 5e-324, 1.7976931348623157e308, 123456789.125, -2.5e-7, 1e22, 1e21, 100.0]
for _ in range(400):
    while True:
        x = struct.unpack("<d", random.getrandbits(64).to_bytes(8, "little"))[0]
        if x == x and abs(x) != float("inf"):
            break
    vals.append(x)
for _ in range(200):
    vals.append(round(random.uniform(-1e6, 1e6), random.randint(0, 8)))
for e in range(-8, 20):
    vals.append(float(f"1e{e}"))
    vals.append(float(f"3.25e{e}"))
Path(__file__).with_name("float-repr.json").write_text(json.dumps([[x.hex(), repr(x)] for x in vals]))
