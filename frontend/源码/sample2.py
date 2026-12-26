import zlib, struct, sys
def read_png(path):
    data=open(path,'rb').read(); pos=8; idat=b''; w=h=ct=None
    while pos<len(data):
        ln=struct.unpack('>I',data[pos:pos+4])[0]; typ=data[pos+4:pos+8]; chunk=data[pos+8:pos+8+ln]
        if typ==b'IHDR': w,h,bd,ct,_,_,_=struct.unpack('>IIBBBBB',chunk)
        elif typ==b'IDAT': idat+=chunk
        elif typ==b'IEND': break
        pos+=12+ln
    raw=zlib.decompress(idat); ch={2:3,6:4}[ct]; stride=w*ch; rows=[]; prev=bytearray(stride); i=0
    for y in range(h):
        f=raw[i]; i+=1; cur=bytearray(raw[i:i+stride]); i+=stride
        for x in range(stride):
            a=cur[x-ch] if x>=ch else 0; b=prev[x]; c=prev[x-ch] if x>=ch else 0
            if f==1: cur[x]=(cur[x]+a)&255
            elif f==2: cur[x]=(cur[x]+b)&255
            elif f==3: cur[x]=(cur[x]+((a+b)//2))&255
            elif f==4:
                p=a+b-c; pa,pb,pc=abs(p-a),abs(p-b),abs(p-c)
                pr=a if(pa<=pb and pa<=pc) else(b if pb<=pc else c); cur[x]=(cur[x]+pr)&255
        rows.append(cur); prev=cur
    return w,h,ch,rows
w,h,ch,rows=read_png(sys.argv[1]); print('尺寸',w,h)
pts={'背景空白':(700,40),'背景底部':(40,680),'任务条浅1':(150,160),'任务条浅2':(450,160),'任务条高亮':(1050,160),'技能点浅':(140,264),'技能点高亮':(140,365),'中间白卡边':(300,220),'右侧白卡':(980,230),'右侧白卡下':(1050,555),'流程卡浅':(380,580),'流程卡高亮':(510,580),'流程卡2':(640,580)}
for name,(x,y) in pts.items():
    if x<w and y<h:
        r,g,b=rows[y][x*ch],rows[y][x*ch+1],rows[y][x*ch+2]; print(f'{name} ({x},{y}): #{r:02X}{g:02X}{b:02X}')
