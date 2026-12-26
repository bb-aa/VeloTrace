import serial,time,re,pathlib,datetime,statistics
from serial.tools.list_ports import comports
ports=[p.device for p in comports() if p.vid==0x1a86 and p.pid==0x7523]
if len(ports)!=1: raise SystemExit('CH340 unavailable')
path=pathlib.Path(datetime.datetime.now().strftime('J9_temp_%Y%m%d_%H%M%S.csv'))
with serial.Serial(ports[0],115200,timeout=.25) as s,path.open('x', buffering=1) as log:
 print(ports,path,flush=True)
 print('seconds,MCU_C',file=log)
 start=time.monotonic();first=None;last=-1;vals=[];raw=b''
 while True:
  b=s.readline();now=time.monotonic()
  if b:raw=b
  m=re.search(rb'MCU=(-?[0-9]+[.][0-9]+) C',b)
  if m:
   if first is None:first=now;print(b,flush=True)
   t=now-first;v=float(m[1]);vals.append(v)
   print('%.3f,%.1f'%(t,v),file=log)
   if int(t)>last:
    print('%.2fs %.1f C'%(t,v),flush=True);last=int(t)
   if v>=65 or (t<5 and v-vals[0]>12):
    print('STOP POWER',flush=True);break
   if t>=20:break
  if first is None and now-start>5 or first is not None and now-first-last>2:
   print('No temperature',raw,flush=True);break
 if vals:print('N/start/end/min/max',len(vals),vals[0],vals[-1],min(vals),max(vals))
