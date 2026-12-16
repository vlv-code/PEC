// tests/test_pec_sync_headers.c - APP-REENROLL-CLIENT (INC-APP401-014): unit test
// for PecSyncComposeHeaders — the pure auth-header composer from gui/ui/pec_sync.h.
//
// Contract under test (server reads both headers independently, appSyncRoutes.ts):
//   fleet token non-empty        -> x-fleet-token sent
//   instance token present       -> x-instance-token sent ADDITIONALLY
//   neither                      -> Content-Type only, no token headers
//   token with control chars     -> SEC-VERDICT C1: that header is NOT sent,
//   (<0x20 or 0x7F)                 PB_WriteAppLog warning names the header and
//                                    the token length; the token value never
//                                    reaches the journal; the other token is
//                                    processed independently (fail-loud, no
//                                    sanitization into a different token).
//
// Stand build (VS2022 x64 prompt, from client/Windows):
//   cl /nologo /utf-8 /W4 /D_CRT_SECURE_NO_WARNINGS /I src ^
//      tests\test_pec_sync_headers.c /Fe"%TEMP%\test_pec_sync_headers.exe"
// pec_sync.h pulls winhttp/ws2_32 via #pragma comment(lib,...); no engine link needed.
// Include order mirrors main.c: winsock2/ws2tcpip BEFORE windows.h (winsock.h must
// never precede winsock2.h), _CRT_RAND_S before any stdlib consumption (rand_s).
#ifndef _CRT_RAND_S
#define _CRT_RAND_S
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <stdio.h>
#include <stdarg.h>

// Unity-build context each GUI main provides before including pec_sync.h:
// main.c gets WM_APP_UPDATE from ui/update.h; pec_sync.h self-guards
// WM_APP_RELOAD_PROFILE but NOT WM_APP_UPDATE.
#define WM_APP_UPDATE (WM_APP + 6)

#include "../gui/profile/profile.h"

// Unity-build globals (main.c / main_imgui.cpp define these before the include).
static PBProfile        g_profile = { 0 };
static CRITICAL_SECTION g_profileCs;
static wchar_t          g_activeProfile[PB_NAME_MAX] = L"Default";

#include "../gui/ui/pec_sync.h"

// Stubs for the engine-side externs pec_sync.h references (never exercised here —
// the test only calls the pure composer). Non-static: profile.h declares them with
// external linkage, so the definitions must match.
COLORREF PB_ParseHexColor(const char* hex, COLORREF defaultCol) { (void)hex; return defaultCol; }
BOOL PB_ProfileSave(const wchar_t* name, const PBProfile* p) { (void)name; (void)p; return TRUE; }
// SEC-VERDICT C3: counting PB_WriteAppLog stub — the C1 rejection scenarios pin
// the warning SIGNAL (call count + formatted message: header name and token
// length, never the token value), so the stub records instead of discarding.
static int  g_logCalls = 0;
static char g_lastLog[512] = { 0 };
void PB_WriteAppLog(const char* fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    vsnprintf_s(g_lastLog, sizeof(g_lastLog), _TRUNCATE, fmt, ap);
    va_end(ap);
    g_logCalls++;
}
static void ResetLog(void) { g_logCalls = 0; g_lastLog[0] = 0; }
void PB_ListNormalize(wchar_t* s) { (void)s; }
void PB_HostsMerge(const wchar_t* ips, const wchar_t* doms, wchar_t* out, size_t cch)
{ (void)ips; (void)doms; (void)out; (void)cch; }

static int g_failed = 0;
#define CHECK(cond) do { if (!(cond)) { printf("FAIL(%d): %s\n", __LINE__, #cond); g_failed++; } } while (0)

static int HasSubstr(const wchar_t* hay, const wchar_t* needle)
{
    return hay && needle && wcsstr(hay, needle) != NULL;
}

int main(void)
{
    wchar_t hdrs[768];

    printf("== both tokens -> both headers ==\n");
    PecSyncComposeHeaders(L"fleet-abc", L"inst-xyz", hdrs, 768);
    CHECK(HasSubstr(hdrs, L"Content-Type: application/json"));
    CHECK(HasSubstr(hdrs, L"x-fleet-token: fleet-abc"));
    CHECK(HasSubstr(hdrs, L"x-instance-token: inst-xyz"));

    printf("== fleet only -> fleet header, no instance header ==\n");
    PecSyncComposeHeaders(L"fleet-abc", L"", hdrs, 768);
    CHECK(HasSubstr(hdrs, L"x-fleet-token: fleet-abc"));
    CHECK(!HasSubstr(hdrs, L"x-instance-token"));

    printf("== empty fleet + instance -> instance only ==\n");
    PecSyncComposeHeaders(L"", L"inst-xyz", hdrs, 768);
    CHECK(!HasSubstr(hdrs, L"x-fleet-token"));
    CHECK(HasSubstr(hdrs, L"x-instance-token: inst-xyz"));

    printf("== both empty -> content-type only, no token headers ==\n");
    PecSyncComposeHeaders(L"", L"", hdrs, 768);
    CHECK(HasSubstr(hdrs, L"Content-Type: application/json"));
    CHECK(!HasSubstr(hdrs, L"x-fleet-token"));
    CHECK(!HasSubstr(hdrs, L"x-instance-token"));

    printf("== NULL tokens tolerated ==\n");
    PecSyncComposeHeaders(NULL, NULL, hdrs, 768);
    CHECK(wcscmp(hdrs, L"Content-Type: application/json") == 0);

    printf("== truncation-safe: oversized token + tiny buffer stay in bounds ==\n");
    wchar_t bigTok[300];
    for (int i = 0; i < 299; i++) bigTok[i] = L'A';
    bigTok[299] = 0;
    PecSyncComposeHeaders(bigTok, L"", hdrs, 64);
    CHECK(wcslen(hdrs) < 64);

    printf("== buffer contract: 768 holds both full-size tokens ==\n");
    wchar_t tok255[256];
    for (int i = 0; i < 255; i++) tok255[i] = L'B';
    tok255[255] = 0;
    int n = PecSyncComposeHeaders(tok255, tok255, hdrs, 768);
    CHECK(n > 0 && (size_t)n < 768);
    CHECK(HasSubstr(hdrs, L"x-fleet-token:") && HasSubstr(hdrs, L"x-instance-token:"));
    CHECK(g_logCalls == 0); // clean tokens never warn

    // ── SEC-VERDICT C1 rejection scenarios ──────────────────────────────────
    printf("== C1a: fleet token with CRLF injection -> header dropped, warning, no x-evil ==\n");
    ResetLog();
    PecSyncComposeHeaders(L"fleet\r\nx-evil: 1", L"", hdrs, 768);
    CHECK(!HasSubstr(hdrs, L"x-fleet-token"));
    CHECK(!HasSubstr(hdrs, L"x-evil"));
    CHECK(wcscmp(hdrs, L"Content-Type: application/json") == 0);
    CHECK(g_logCalls == 1);
    CHECK(strstr(g_lastLog, "x-fleet-token") != NULL);        // warning names the header
    CHECK(strstr(g_lastLog, "16") != NULL);                   // and the token length (5+2+9)
    CHECK(strstr(g_lastLog, "x-evil") == NULL);               // token value never logged
    CHECK(strstr(g_lastLog, "fleet\r\nx-evil: 1") == NULL);

    printf("== C1b: instance token with control chars -> instance dropped, fleet kept ==\n");
    ResetLog();
    PecSyncComposeHeaders(L"fleet-abc", L"inst\r\nx-evil2: 1", hdrs, 768);
    CHECK(HasSubstr(hdrs, L"x-fleet-token: fleet-abc"));      // second token processed independently
    CHECK(!HasSubstr(hdrs, L"x-instance-token"));
    CHECK(!HasSubstr(hdrs, L"x-evil2"));
    CHECK(g_logCalls == 1);
    CHECK(strstr(g_lastLog, "x-instance-token") != NULL);
    CHECK(strstr(g_lastLog, "x-evil2") == NULL);

    printf("== C1c: both tokens dirty -> Content-Type only, two warnings ==\n");
    ResetLog();
    PecSyncComposeHeaders(L"f\r\nA: 1", L"i\r\nB: 2", hdrs, 768);
    CHECK(wcscmp(hdrs, L"Content-Type: application/json") == 0);
    CHECK(g_logCalls == 2);

    printf("== C1d: dirty fleet + clean instance -> instance header present, fleet absent ==\n");
    ResetLog();
    PecSyncComposeHeaders(L"bad\r\ntok", L"inst-ok", hdrs, 768);
    CHECK(!HasSubstr(hdrs, L"x-fleet-token"));
    CHECK(HasSubstr(hdrs, L"x-instance-token: inst-ok"));
    CHECK(g_logCalls == 1);
    CHECK(strstr(g_lastLog, "x-fleet-token") != NULL);

    printf("== C1e: token with 0x7F (DEL) rejected ==\n");
    wchar_t delTok[8];
    wcscpy_s(delTok, 8, L"tok\x7F");
    ResetLog();
    PecSyncComposeHeaders(delTok, L"", hdrs, 768);
    CHECK(!HasSubstr(hdrs, L"x-fleet-token"));
    CHECK(g_logCalls == 1);
    CHECK(strstr(g_lastLog, "x-fleet-token") != NULL);

    printf("\n%s (%d failure(s))\n", g_failed ? "RED" : "GREEN", g_failed);
    return g_failed ? 1 : 0;
}
