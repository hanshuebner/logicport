/* FTD2XX.dll that forwards FTDI's D2XX calls to ftd2xx_bridge.py over TCP.
 *
 * request:  u32 op, a, b, c, n; n bytes
 * reply:    u32 status, x, y, z, n; n bytes
 * Op numbers are shared with ftd2xx_bridge.py.
 */
#include <winsock2.h>
#include <windows.h>
#include <string.h>

typedef DWORD FT_STATUS;
typedef PVOID FT_HANDLE;
#define API __declspec(dllexport) FT_STATUS __stdcall
#define HANDLE_VALUE ((FT_HANDLE)0x1034)
enum { FT_OK = 0, FT_INVALID_HANDLE = 1, FT_IO_ERROR = 4, FT_INVALID_PARAMETER = 6, FT_NOT_SUPPORTED = 17 };
enum { OP_COUNT = 1, OP_INFO, OP_OPEN, OP_CLOSE, OP_READ, OP_WRITE, OP_STATUS, OP_CONTROL, OP_CONTROL_IN,
       OP_PURGE, OP_TIMEOUTS, OP_NOTE, OP_BAUD };

static SOCKET sock = INVALID_SOCKET;
static CRITICAL_SECTION lock;

BOOL WINAPI DllMain(HINSTANCE h, DWORD why, LPVOID r)
{
    if (why == DLL_PROCESS_ATTACH)
        InitializeCriticalSection(&lock);
    return TRUE;
}

static int xfer(char *p, int n, int out)
{
    while (n > 0) {
        int k = out ? send(sock, p, n, 0) : recv(sock, p, n, 0);
        if (k <= 0)
            return 0;
        p += k;
        n -= k;
    }
    return 1;
}

static int dial(void)
{
    WSADATA w;
    struct sockaddr_in a = {0};
    int one = 1;
    if (sock != INVALID_SOCKET)
        return 1;
    WSAStartup(MAKEWORD(2, 2), &w);
    sock = socket(AF_INET, SOCK_STREAM, 0);
    a.sin_family = AF_INET;
    a.sin_port = htons(10340);
    a.sin_addr.s_addr = inet_addr("127.0.0.1");
    if (connect(sock, (struct sockaddr *)&a, sizeof a)) {
        closesocket(sock);
        sock = INVALID_SOCKET;
        return 0;
    }
    setsockopt(sock, IPPROTO_TCP, TCP_NODELAY, (char *)&one, sizeof one);
    return 1;
}

/* v receives x, y, z; at most max reply bytes land in reply. */
static FT_STATUS call(DWORD op, DWORD a, DWORD b, DWORD c, const void *data, DWORD n, DWORD v[3], void *reply, DWORD max)
{
    DWORD q[5] = {op, a, b, c, n}, r[5] = {FT_IO_ERROR};
    char drop[256];
    int ok;
    EnterCriticalSection(&lock);
    ok = dial() && xfer((char *)q, sizeof q, 1) && (!n || xfer((char *)data, n, 1)) && xfer((char *)r, sizeof r, 0);
    if (ok) {
        DWORD take = r[4] < max ? r[4] : max, rest = r[4] - take;
        ok = !take || xfer(reply, take, 0);
        while (ok && rest) {
            DWORD k = rest < sizeof drop ? rest : sizeof drop;
            ok = xfer(drop, k, 0);
            rest -= k;
        }
        if (v)
            memcpy(v, r + 1, 12);
    }
    if (!ok && sock != INVALID_SOCKET) {
        closesocket(sock);
        sock = INVALID_SOCKET;
    }
    LeaveCriticalSection(&lock);
    return ok ? r[0] : FT_IO_ERROR;
}

static FT_STATUS note(const char *s, DWORD a, DWORD b, DWORD c) { return call(OP_NOTE, a, b, c, s, strlen(s), 0, 0, 0); }
static FT_STATUS control(DWORD req, DWORD value, DWORD index) { return call(OP_CONTROL, req, value, index, 0, 0, 0, 0, 0); }
static FT_STATUS control_in(DWORD req, DWORD index, void *p, DWORD n) { return call(OP_CONTROL_IN, req, index, n, 0, 0, 0, p, n); }

/* Device strings: which = 1 serial, 2 description */
static FT_STATUS info(DWORD which, char *p, DWORD v[3])
{
    char s[64] = {0};
    FT_STATUS st = call(OP_INFO, which, 0, 0, 0, 0, v, s, sizeof s - 1);
    if (st == FT_OK && p)
        strcpy(p, s);
    return st;
}

API FT_ListDevices(PVOID a1, PVOID a2, DWORD flags)
{
    DWORD v[3] = {0};
    FT_STATUS st;
    note("FT_ListDevices", (DWORD)a1, (DWORD)a2, flags);
    st = call(OP_COUNT, 0, 0, 0, 0, 0, v, 0, 0);
    if (st)
        return st;
    if (flags & 0x80000000) {
        *(DWORD *)a1 = v[0];
        return FT_OK;
    }
    if (!v[0])
        return 2;
    if (flags & 0x40000000)
        return (DWORD)a1 ? 2 : info(flags & 2 ? 2 : 1, a2, 0);
    if (flags & 0x20000000) {
        if (a2)
            *(DWORD *)a2 = 1;
        return info(flags & 2 ? 2 : 1, ((char **)a1)[0], 0);
    }
    return FT_INVALID_PARAMETER;
}
API FT_CreateDeviceInfoList(LPDWORD n)
{
    DWORD v[3] = {0};
    FT_STATUS st = call(OP_COUNT, 0, 0, 0, 0, 0, v, 0, 0);
    *n = v[0];
    return st;
}
API FT_GetDeviceInfoDetail(DWORD i, LPDWORD flags, LPDWORD type, LPDWORD id, LPDWORD loc, PCHAR serial, PCHAR desc, FT_HANDLE *h)
{
    DWORD v[3] = {0};
    FT_STATUS st = i ? 2 : info(1, serial, v);
    if (st)
        return st;
    if (flags) *flags = 0;
    if (type) *type = v[1];
    if (id) *id = v[0];
    if (loc) *loc = 1;
    if (h) *h = 0;
    return info(2, desc, 0);
}
API FT_Open(int i, FT_HANDLE *h)
{
    FT_STATUS st = call(OP_OPEN, i, 0, 0, 0, 0, 0, 0, 0);
    *h = st ? 0 : HANDLE_VALUE;
    return st;
}
API FT_OpenEx(PVOID arg, DWORD flags, FT_HANDLE *h)
{
    note("FT_OpenEx", (DWORD)arg, flags, 0);
    if (flags & 3)
        note((char *)arg, 0, 0, 0);
    return FT_Open(0, h);
}
API FT_Close(FT_HANDLE h) { return call(OP_CLOSE, 0, 0, 0, 0, 0, 0, 0, 0); }
API FT_Read(FT_HANDLE h, LPVOID p, DWORD n, LPDWORD got)
{
    DWORD v[3] = {0};
    FT_STATUS st = call(OP_READ, n, 0, 0, 0, 0, v, p, n);
    *got = v[0];
    return st;
}
API FT_Write(FT_HANDLE h, LPVOID p, DWORD n, LPDWORD put)
{
    DWORD v[3] = {0};
    FT_STATUS st = call(OP_WRITE, 0, 0, 0, p, n, v, 0, 0);
    *put = v[0];
    return st;
}
API FT_GetStatus(FT_HANDLE h, LPDWORD rx, LPDWORD tx, LPDWORD ev)
{
    DWORD v[3] = {0};
    FT_STATUS st = call(OP_STATUS, 0, 0, 0, 0, 0, v, 0, 0);
    if (rx) *rx = v[0];
    if (tx) *tx = 0;
    if (ev) *ev = 0;
    return st;
}
API FT_GetQueueStatus(FT_HANDLE h, LPDWORD rx) { return FT_GetStatus(h, rx, 0, 0); }
API FT_ResetDevice(FT_HANDLE h) { return control(0, 0, 0); }
API FT_ResetPort(FT_HANDLE h) { return note("FT_ResetPort", 0, 0, 0); }
API FT_CyclePort(FT_HANDLE h) { note("FT_CyclePort", 0, 0, 0); return FT_NOT_SUPPORTED; }
API FT_Rescan(void) { return note("FT_Rescan", 0, 0, 0); }
API FT_Reload(WORD vid, WORD pid) { return note("FT_Reload", vid, pid, 0); }
API FT_Purge(FT_HANDLE h, ULONG mask) { return call(OP_PURGE, mask, 0, 0, 0, 0, 0, 0, 0); }
API FT_SetTimeouts(FT_HANDLE h, ULONG r, ULONG w) { return call(OP_TIMEOUTS, r, w, 0, 0, 0, 0, 0, 0); }
API FT_SetBaudRate(FT_HANDLE h, ULONG baud) { return call(OP_BAUD, baud, 0, 0, 0, 0, 0, 0, 0); }
API FT_SetDivisor(FT_HANDLE h, USHORT d) { return control(3, d, 0); }
API FT_SetDataCharacteristics(FT_HANDLE h, UCHAR bits, UCHAR stop, UCHAR parity) { return control(4, bits | parity << 8 | stop << 11, 0); }
API FT_SetFlowControl(FT_HANDLE h, USHORT flow, UCHAR xon, UCHAR xoff) { return control(2, xon | xoff << 8, flow); }
API FT_SetDtr(FT_HANDLE h) { return control(1, 0x0101, 0); }
API FT_ClrDtr(FT_HANDLE h) { return control(1, 0x0100, 0); }
API FT_SetRts(FT_HANDLE h) { return control(1, 0x0202, 0); }
API FT_ClrRts(FT_HANDLE h) { return control(1, 0x0200, 0); }
API FT_SetChars(FT_HANDLE h, UCHAR ev, UCHAR even, UCHAR er, UCHAR eren)
{
    FT_STATUS st = control(6, ev | (even ? 0x100 : 0), 0);
    return st ? st : control(7, er | (eren ? 0x100 : 0), 0);
}
API FT_SetLatencyTimer(FT_HANDLE h, UCHAR ms) { return control(9, ms, 0); }
API FT_GetLatencyTimer(FT_HANDLE h, PUCHAR ms) { return control_in(10, 0, ms, 1); }
API FT_SetBitMode(FT_HANDLE h, UCHAR mask, UCHAR mode) { return control(11, mask | mode << 8, 0); }
API FT_GetBitMode(FT_HANDLE h, PUCHAR pins) { return control_in(12, 0, pins, 1); }
API FT_SetUSBParameters(FT_HANDLE h, ULONG in, ULONG out) { return note("FT_SetUSBParameters", in, out, 0); }
API FT_SetDeadmanTimeout(FT_HANDLE h, ULONG t) { return note("FT_SetDeadmanTimeout", t, 0, 0); }
API FT_SetResetPipeRetryCount(FT_HANDLE h, DWORD n) { return note("FT_SetResetPipeRetryCount", n, 0, 0); }
API FT_StopInTask(FT_HANDLE h) { return note("FT_StopInTask", 0, 0, 0); }
API FT_RestartInTask(FT_HANDLE h) { return note("FT_RestartInTask", 0, 0, 0); }
API FT_SetEventNotification(FT_HANDLE h, DWORD mask, PVOID arg) { note("FT_SetEventNotification", mask, 0, 0); return FT_NOT_SUPPORTED; }
API FT_GetModemStatus(FT_HANDLE h, LPDWORD s) { *s = 0; return control_in(5, 0, s, 2); }
API FT_GetDriverVersion(FT_HANDLE h, LPDWORD v) { *v = 0x00020824; return note("FT_GetDriverVersion", 0, 0, 0); }
API FT_GetLibraryVersion(LPDWORD v) { *v = 0x00030204; return note("FT_GetLibraryVersion", 0, 0, 0); }
API FT_GetDeviceInfo(FT_HANDLE h, LPDWORD type, LPDWORD id, PCHAR serial, PCHAR desc, PVOID dummy)
{
    DWORD v[3] = {0};
    FT_STATUS st = info(1, serial, v);
    if (type) *type = v[1];
    if (id) *id = v[0];
    return st ? st : info(2, desc, 0);
}
API FT_ReadEE(FT_HANDLE h, DWORD word, LPWORD value) { return control_in(0x90, word, value, 2); }
/* Writing the EEPROM is refused. */
API FT_WriteEE(FT_HANDLE h, DWORD word, WORD value) { note("FT_WriteEE refused", word, value, 0); return FT_NOT_SUPPORTED; }
API FT_EraseEE(FT_HANDLE h) { note("FT_EraseEE refused", 0, 0, 0); return FT_NOT_SUPPORTED; }
API FT_EE_UAWrite(FT_HANDLE h, PUCHAR p, DWORD n) { note("FT_EE_UAWrite refused", n, 0, 0); return FT_NOT_SUPPORTED; }
API FT_EE_Program(FT_HANDLE h, PVOID p) { note("FT_EE_Program refused", 0, 0, 0); return FT_NOT_SUPPORTED; }

/* The user area follows the three strings and a 4-byte PnP record; the last word is the checksum. */
static FT_STATUS user_area(BYTE e[128], DWORD *start, DWORD *size)
{
    DWORD i;
    for (i = 0; i < 64; i++) {
        FT_STATUS st = control_in(0x90, i, e + 2 * i, 2);
        if (st)
            return st;
    }
    *start = (e[18] & 0x7f) + e[19] + 4;
    *size = *start < 126 ? 126 - *start : 0;
    return FT_OK;
}

/* The common part of FT_PROGRAM_DATA. Newer programs put three DWORDs before it:
 * signature 0, signature 0xffffffff and a version. */
typedef struct {
    WORD vendor, product;
    char *manufacturer, *manufacturer_id, *description, *serial;
    WORD max_power, pnp, self_powered, remote_wakeup;
    UCHAR rev4, iso_in, iso_out, pull_down, ser_num, usb_version_enable;
    WORD usb_version;
} PROGRAM_DATA;

static void ee_string(const BYTE e[128], int at, char *p, DWORD max)
{
    const BYTE *d = e + (e[at] & 0x7f);
    DWORD i, n = d[0] >= 2 ? (d[0] - 2) / 2 : 0;
    if (!p)
        return;
    for (i = 0; i < n && i < max; i++)
        p[i] = d[2 + 2 * i];
    p[i] = 0;
}
static FT_STATUS ee_read(PROGRAM_DATA *p, char *man, char *id, char *desc, char *serial)
{
    BYTE e[128];
    DWORD start, size;
    FT_STATUS st = user_area(e, &start, &size);
    if (st)
        return st;
    p->vendor = e[2] | e[3] << 8;
    p->product = e[4] | e[5] << 8;
    ee_string(e, 14, man, 31);
    ee_string(e, 18, id, 2);
    ee_string(e, 16, desc, 63);
    ee_string(e, 18, serial, 15);
    p->max_power = e[9] * 2;
    p->pnp = !e[start - 2];
    p->self_powered = e[8] >> 6 & 1;
    p->remote_wakeup = e[8] >> 5 & 1;
    p->rev4 = e[7] == 4;
    p->iso_in = e[10] & 1;
    p->iso_out = e[10] >> 1 & 1;
    p->pull_down = e[10] >> 2 & 1;
    p->ser_num = e[10] >> 3 & 1;
    p->usb_version_enable = e[10] >> 4 & 1;
    p->usb_version = e[12] | e[13] << 8;
    return FT_OK;
}
static PROGRAM_DATA *program_data(DWORD *p)
{
    note("FT_EE_Read", p[0], p[1], p[2]);
    return (PROGRAM_DATA *)(p[0] == 0 && p[1] == 0xffffffff ? p + 3 : p);
}
API FT_EE_Read(FT_HANDLE h, DWORD *data)
{
    PROGRAM_DATA *p = program_data(data);
    return ee_read(p, p->manufacturer, p->manufacturer_id, p->description, p->serial);
}
API FT_EE_ReadEx(FT_HANDLE h, DWORD *data, char *man, char *id, char *desc, char *serial)
{
    return ee_read(program_data(data), man, id, desc, serial);
}
API FT_EE_UASize(FT_HANDLE h, LPDWORD size)
{
    BYTE e[128];
    DWORD start;
    note("FT_EE_UASize", 0, 0, 0);
    return user_area(e, &start, size);
}
API FT_EE_UARead(FT_HANDLE h, PUCHAR p, DWORD n, LPDWORD got)
{
    BYTE e[128];
    DWORD start, size;
    FT_STATUS st;
    note("FT_EE_UARead", n, 0, 0);
    st = user_area(e, &start, &size);
    if (st)
        return st;
    *got = n < size ? n : size;
    memcpy(p, e + start, *got);
    return FT_OK;
}
