"""Stream a PCB1_1 MTxxxx.BIN log, using only Python 3 standard libraries."""
import argparse
import binascii
import collections
import csv
import struct

SIZES = {b'POS1':16, b'BRG1':16, b'IMU1':24, b'REC1':76}

def audit(stream, writer=None):
    stats = collections.defaultdict(lambda:dict(count=0, gaps=0, elapsed=0, max_dt=0))
    previous = {}
    if writer:
        writer.writerow('type us seq raw ax ay az gx gy gz temp_raw imu_us pos_us bridge_us vertical flags pos bridge net roll_deg pitch_deg yaw_deg error'.split())
    while True:
        offset = stream.tell()
        tag = stream.read(4)
        if not tag:
            break
        if tag not in SIZES:
            raise ValueError('unknown tag at byte %d' % offset)
        raw = stream.read(SIZES[tag]-4)
        if len(raw) != SIZES[tag]-4:
            raise ValueError('incomplete record at byte %d' % offset)
        key = tag.decode()
        seq = None
        if tag == b'REC1':
            imu,pos,br,z = struct.unpack_from('<IIIf',raw)
            frame = raw[16:]
            fields = struct.unpack('<HBBII9hH4ifHH',frame)
            if fields[:2] != (0xaa55,1) or binascii.crc_hqx(frame[:54],65535)!=fields[-1]:
                raise ValueError('bad ePath header or CRC at byte %d' % offset)
            seq,t = fields[3:5]
            values = ['']*8+[imu,pos,br,z,fields[2],fields[18],fields[16],fields[17],
                              fields[12]/100,fields[13]/100,fields[15]/100,fields[20]]
        elif tag == b'IMU1':
            t,*sample = struct.unpack('<I7h2x',raw)
            values = ['']+sample
        else:
            t,seq,value = struct.unpack('<IIi',raw)
            values = [value]
        row=stats[key]
        if key in previous:
            pt,ps=previous[key]
            dt=(t-pt)&0xffffffff
            row['elapsed']+=dt
            row['max_dt']=max(row['max_dt'],dt)
            if seq is not None:
                row['gaps']+=(seq-ps-1)&0xffffffff
        row['count']+=1
        previous[key]=(t,seq)
        if writer:
            writer.writerow([key,t,seq]+values+['']*(20-len(values)))
    if not stats:
        raise ValueError('empty log')
    for row in stats.values():
        row['Hz']=round(1e6*(row['count']-1)/row['elapsed'],2) if row['elapsed'] else None
    return dict(stats)

if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('log')
    parser.add_argument('--csv')
    args=parser.parse_args()
    with open(args.log,'rb') as source:
        if args.csv:
            with open(args.csv,'x',newline='') as out:
                results=audit(source,csv.writer(out))
        else:
            results=audit(source)
    for channel,data in results.items():
        print(channel,data)
