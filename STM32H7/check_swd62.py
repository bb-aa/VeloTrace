import ctypes as c,struct,time,serial
k=c.WinDLL('kernel32',use_last_error=True)
w=c.WinDLL('winusb',use_last_error=True)
k.CreateFileW.restype=c.c_void_p
f=c.c_void_p(k.CreateFileW(r'\\?\USB#VID_0483&PID_3748#6&1c53db42&1&2#{dee824ef-729b-4a0e-9c14-b7117d33a817}',0xc0000000,3,None,3,0x40000000,None))
h=c.c_void_p()
def check(x):
 if not x:raise c.WinError(c.get_last_error())
check(w.WinUsb_Initialize(f,c.byref(h)))
def cmd(s,n):
 a=c.c_ulong()
 check(w.WinUsb_WritePipe(h,2,s.ljust(16,b'\0'),16,c.byref(a),None))
 b=c.create_string_buffer(n)
 check(w.WinUsb_ReadPipe(h,129,b,n,c.byref(a),None))
 assert a.value==n
 return b.raw
mode=cmd(bytes.fromhex('f5'),2)[0]
print('mode',mode,flush=True)
if mode==0:
 check(w.WinUsb_WritePipe(h,2,bytes.fromhex('f307').ljust(16,b'\0'),16,c.byref(c.c_ulong()),None))
 time.sleep(.25)
 mode=cmd(bytes.fromhex('f5'),2)[0]
 print('mode',mode)
if mode in (1,2):
 if mode==1:print(cmd(bytes.fromhex('f230a3'),2))
else:raise ValueError(mode)
def read():
 b=cmd(bytes.fromhex('f207')+struct.pack('<IH',0x2402e020,248),248)
 return struct.unpack('<62I',b)
time.sleep(.2); x=read()
print(x[:15],x[41:],flush=True)
assert x[0]==400 and x[3] in range(950,1051)
try:
 s=serial.Serial('COM15',115200,timeout=.1)
except Exception as e:print(e);s=None
with open('idle_swd_'+str(int(time.time()))+'.csv','w') as log:
 for i in range(21):
  y=read()
  print(*y,sep=',',file=log,flush=True)
  if i%10==0:print(i,y[:15],y[41:],flush=True)
  if s:
   data=s.read_all()
   if i in (1,20):print(data.splitlines()[1:2])
  if i<20:time.sleep(1)


