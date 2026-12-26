import socket, json, time, struct, binascii, sys, pathlib, datetime
duration=int(sys.argv[1])
path=pathlib.Path('bench_'+datetime.datetime.now().strftime('%Y%m%d_%H%M%S'))
path.mkdir()
print(path,flush=True)
buf=bytearray()
last=seq0=us0=us=None
good=bad=gaps=resets=0
pauses=[]
hist=[]
status=[]
with socket.create_connection(('192.168.4.1',8080),4) as s, (path/'stream.tcp').open('wb') as out:
    print('local',s.getsockname(),flush=True)
    s.settimeout(.15)
    s.sendall(b'STREAM ON\n')
    start=prior=time.perf_counter()
    prev=0
    next_status=1
    while time.perf_counter()-start<duration:
        t=time.perf_counter()-start
        if t>=next_status:
            if next_status%5==1:s.sendall(b'STATUS\n')
            hist.append(good-prev)
            prev=good
            next_status+=1
        try: data=s.recv(65536)
        except socket.timeout:continue
        except OSError as e:print(e);break
        if not data:print('EOF');break
        out.write(data)
        buf.extend(data)
        old=good
        while len(buf)>=7:
            if buf.startswith(b'STATUS '):
                k=buf.find(b'\n')
                if k<0:break
                r=json.loads(bytes(buf[7:k]))
                status.append(r)
                print(round(t,1),good,gaps,r.get('uart_frames'),r.get('queued'),r.get('peak'),r.get('q_drops'),r.get('uart_err'),flush=True)
                del buf[:k+1]
            elif buf.startswith(b'\x55\xaa\x01'):
                if len(buf)<56:break
                if binascii.crc_hqx(buf[:54],65535)!=int.from_bytes(buf[54:56],'little'):
                    bad+=1;del buf[0];continue
                seq,us=struct.unpack_from('<II',buf,4)
                del buf[:56]
                if last is None:seq0,us0=seq,us
                else:
                    diff=(seq-last)&0xffffffff
                    if 0<diff<0x80000000:gaps+=diff-1
                    else:resets+=1
                good+=1
                last=seq
            else:del buf[0]
        if good>old:
            now=time.perf_counter()
            pauses.append((now-prior)*1000)
            prior=now
    elapsed=time.perf_counter()-start
    try:s.sendall(b'STREAM OFF\n')
    except OSError:pass
pauses.sort()
summary=dict(seconds=round(elapsed,3),frames=good,first=seq0,last=last,device_seconds=((us-us0)&0xffffffff)/1e6 if good else None,rate=round(good/elapsed,2),crc=bad,gaps=gaps,resets=resets,max_pause_ms=round(max(pauses+[1000*(time.perf_counter()-prior)]),2),p99_ms=round(pauses[int(.99*len(pauses))],2) if pauses else None,per_second=hist)
print(summary)
(path/'result.json').write_text(json.dumps(dict(summary=summary,status=status),indent=2))
