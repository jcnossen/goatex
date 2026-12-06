"""Shared Win32 declarations and control helpers for GUI reviews."""
import ctypes as C
from ctypes import wintypes as W
import time

u, k = C.windll.user32, C.windll.kernel32
HWND = W.HWND
callback = C.WINFUNCTYPE(W.BOOL, HWND, W.LPARAM)
u.CreateDesktopW.restype = W.HANDLE
u.CreateDesktopW.argtypes = [W.LPCWSTR,W.LPCWSTR,C.c_void_p,W.DWORD,W.DWORD,C.c_void_p]
u.SetThreadDesktop.argtypes = [W.HANDLE]
u.EnumDesktopWindows.argtypes = [W.HANDLE,callback,W.LPARAM]
u.EnumChildWindows.argtypes = [HWND,callback,W.LPARAM]
u.SendMessageW.argtypes = [HWND,W.UINT,W.WPARAM,W.LPARAM]
u.SendMessageW.restype = W.LPARAM
u.GetWindowTextW.argtypes = [HWND,W.LPWSTR,C.c_int]
u.GetClassNameW.argtypes = [HWND,W.LPWSTR,C.c_int]
k.CloseHandle.argtypes = [W.HANDLE]
k.TerminateProcess.argtypes = [W.HANDLE,W.UINT]

class Startup(C.Structure):
    _fields_ = [("cb", W.DWORD),("reserved",W.LPWSTR),("desktop",W.LPWSTR),("title",W.LPWSTR),
                ("x",W.DWORD),("y",W.DWORD),("w",W.DWORD),("h",W.DWORD),("cx",W.DWORD),
                ("cy",W.DWORD),("fill",W.DWORD),("flags",W.DWORD),("show",W.WORD),
                ("cbReserved",W.WORD),("reserved2",C.c_void_p),("stdin",W.HANDLE),
                ("stdout",W.HANDLE),("stderr",W.HANDLE)]
class Process(C.Structure):
    _fields_=[("process",W.HANDLE),("thread",W.HANDLE),("pid",W.DWORD),("tid",W.DWORD)]

def windows(desk=None,parent=None):
    found=[]
    @callback
    def collect(h,_):
        buf=C.create_unicode_buffer(512); u.GetClassNameW(h,buf,len(buf)); cls=buf.value
        u.GetWindowTextW(h,buf,len(buf)); found.append((h,cls,buf.value))
        return True
    if parent: u.EnumChildWindows(parent,collect,0)
    else: u.EnumDesktopWindows(desk,collect,0)
    return found

def until(f):
    end=time.monotonic()+25
    while time.monotonic()<end:
        try:
            result=f()
        except (PermissionError, FileNotFoundError):
            # The native editor replaces files atomically. A read that races
            # the Windows rename can see a transient sharing violation.
            result=None
        if result: return result
        time.sleep(.04)
    raise RuntimeError("Timed out: "+f.__name__)

import struct
import zlib

u.SetProcessDPIAware()
g=C.windll.gdi32
for api,inputs,result in [
    (u.GetDC,[HWND],W.HDC),(u.ReleaseDC,[HWND,W.HDC],C.c_int),
    (g.CreateCompatibleDC,[W.HDC],W.HDC),(g.CreateCompatibleBitmap,[W.HDC,C.c_int,C.c_int],W.HBITMAP),
    (g.SelectObject,[W.HDC,W.HGDIOBJ],W.HGDIOBJ),(g.DeleteObject,[W.HGDIOBJ],W.BOOL),
    (g.DeleteDC,[W.HDC],W.BOOL),(u.PrintWindow,[HWND,W.HDC,W.UINT],W.BOOL),
    (g.GetDIBits,[W.HDC,W.HBITMAP,W.UINT,W.UINT,C.c_void_p,C.c_void_p,W.UINT],C.c_int),
    (u.GetClientRect,[HWND,C.POINTER(W.RECT)],W.BOOL),(u.GetWindowRect,[HWND,C.POINTER(W.RECT)],W.BOOL),
    (u.ClientToScreen,[HWND,C.POINTER(W.POINT)],W.BOOL),(u.IsWindowVisible,[HWND],W.BOOL),
    (u.SetWindowPos,[HWND,HWND,C.c_int,C.c_int,C.c_int,C.c_int,W.UINT],W.BOOL),
    (u.PostMessageW,[HWND,W.UINT,W.WPARAM,W.LPARAM],W.BOOL),
]:
    api.argtypes=inputs; api.restype=result

def dimensions(h):
    r=W.RECT();u.GetClientRect(h,C.byref(r));p=W.POINT(0,0);u.ClientToScreen(h,C.byref(p))
    return (p.x,p.y,r.right,r.bottom)

def grab(frame,path,include_titlebar=False):
    _,_,w,h=dimensions(frame)
    if include_titlebar:
        bounds=W.RECT()
        assert u.GetWindowRect(frame,C.byref(bounds))
        w,h=bounds.right-bounds.left,bounds.bottom-bounds.top
    dc=u.GetDC(frame);mem=g.CreateCompatibleDC(dc);bmp=g.CreateCompatibleBitmap(dc,w,h)
    old=g.SelectObject(mem,bmp)
    try:
        assert u.PrintWindow(frame,mem,2 if include_titlebar else 3)
        info=C.create_string_buffer(struct.pack("<IiiHHIIiiII",40,w,-h,1,32,0,0,0,0,0,0))
        data=C.create_string_buffer(w*h*4)
        assert g.GetDIBits(mem,bmp,0,h,data,info,0)
        px=data.raw; rows=bytearray()
        for y in range(h):
            row=px[y*w*4:(y+1)*w*4];rgb=bytearray(w*3)
            rgb[0::3]=row[2::4];rgb[1::3]=row[1::4];rgb[2::3]=row[0::4]
            rows+=b"\0"+rgb
        def chunk(name,v):return struct.pack(">I",len(v))+name+v+struct.pack(">I",zlib.crc32(name+v))
        path.write_bytes(b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",w,h,8,2,0,0,0))+chunk(b"IDAT",zlib.compress(rows))+chunk(b"IEND",b""))
    finally:
        g.SelectObject(mem,old);g.DeleteObject(bmp);g.DeleteDC(mem);u.ReleaseDC(frame,dc)

def click(h,x=5,y=5,shift=False,twice=False):
    pos=(int(y)<<16)|int(x)
    for msg in ([0x201,0x202,0x203,0x202] if twice else [0x201,0x202]):
        u.SendMessageW(h,msg,(4 if shift else 0)|(1 if msg!=0x202 else 0),pos)
    time.sleep(.13)
