from io import BytesIO, StringIO
from audit import audit
import struct, binascii, csv

def record(i,t):
    f=struct.pack('<HBBII',0xaa55,1,31,i,t)+bytes(42)
    return struct.pack('<4sIIIf',b'REC1',t,t,t,1.25)+f+struct.pack('<H',binascii.crc_hqx(f,65535))

samples=bytearray()
for i in range(2000):
    t=(0xffff0000+i*500)&0xffffffff
    for tag in [b'BRG1',b'POS1']:
        samples.extend(struct.pack('<4sIIi',tag,t,i,-8388608))
    if not i%2:
        samples.extend(struct.pack('<4sI7h2x',b'IMU1',t,*([1]*7)))
        samples.extend(record(i//2,t))
out=StringIO()
r=audit(BytesIO(samples),csv.writer(out))
print(r)
assert r['REC1']['Hz']==r['IMU1']['Hz']==1000
assert r['POS1']['Hz']==r['BRG1']['Hz']==2000
assert all(x['gaps']==0 for x in r.values())
assert all(len(row)==23 for row in csv.reader(StringIO(out.getvalue())))
assert audit(BytesIO(record(1,0)+record(3,2000)))['REC1']['gaps']==1
for damaged in [samples[:-1],b'????',record(1,0)[:-2]+bytes(2)]:
    try: audit(BytesIO(damaged))
    except ValueError: continue
    raise AssertionError('corruption missed')
print('PASS')
