import binascii
from pathlib import Path
import subprocess
import sys
import tempfile

def valid(data):
    out=bytearray()
    i=0
    while True:
        i=data.find(b'\x55\xaa\x01',i)
        if i<0 or i+56>len(data):
            return out
        frame=data[i:i+56]
        if binascii.crc_hqx(frame[:54],65535)==int.from_bytes(frame[54:],'little'):
            out.extend(frame)
            i+=56
        else:
            i+=1

root=Path(__file__).resolve().parents[1]
files=sorted((root.parents[1]/'UI').glob('epath-*/*.tcp'))
with tempfile.TemporaryDirectory() as tmp:
    exe=Path(tmp)/'replay.exe'
    subprocess.run(['gcc','-std=c11','-O2','-Wall','-Werror','-Imain','tests/replay.c',
                    'main/epath_protocol.c','-o',str(exe)],cwd=str(root),check=True)
    reference=b''.join(valid(p.read_bytes()) for p in files)
    actual=subprocess.check_output([str(exe),*map(str,files)])
    assert reference==actual
    print('ePath files:',len(files),'frames:',len(actual)//56,'byte equality PASS')
    if files:
        assert actual
