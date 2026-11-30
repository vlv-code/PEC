// tests/test_path_rules.c - APP-PATH-RULES-P1 (ii): MSVC-standalone unit harness for
// the per-app rule process matchers. The engine TU is #included directly so the
// shipped behavior (not a copy) is what is under test:
//   match_process_pattern / match_process_list (pb_rules.c), wildcard_match.
//
// Stand build (VS2022 x64 prompt, from client/Windows):
//   cl /nologo /utf-8 /W4 /D_CRT_SECURE_NO_WARNINGS ^
//      /I "C:\WinDivert-2.2.2-A\include" /I src tests\test_path_rules.c ^
//      /Fe"%TEMP%\test_path_rules.exe"
// Exit code 0 = all green; failures are printed with line numbers.
#include "..\src\pb_rules.c"

#include "../src/service/pb_proto.h"
/* APP-PATH-RULES-P1(4): a rule path rides the existing proc string over IPC — one
   PB_MSG_MAX (64 KiB) message swallows MAX_PROCESS_NAME (1024) paths many times
   over. Compile-time guard keeps that contract visible. */
typedef char pb_msg_fits_paths[(PB_MSG_MAX >= 4096) ? 1 : -1];

/* Build/stand note: the harness links the full engine TU set (ProxyBridge.c,
   pb_util.c, pb_process.c, pb_proxy.c, pb_dns.c, pb_socks5.c, pb_http.c,
   pb_conntrack.c, pb_relay.c, pb_sockmap.c) exactly like compile.ps1 builds the
   DLL — `running` and `log_message` consumed by pb_rules.c come from those TUs,
   so the shipped matchers run against the real process-name source. */

static int g_failed = 0;
#define CHECK(cond) do { if (!(cond)) { printf("FAIL(%d): %s\n", __LINE__, #cond); g_failed++; } } while (0)

int main(void)
{
    printf("== match_process_pattern: separator branch (full-path patterns) ==\n");
    CHECK(match_process_pattern("C:\\Apps\\app.exe", "C:\\Apps\\app.exe"));
    CHECK(match_process_pattern("c:\\apps\\APP.EXE", "C:\\APPS\\app.exe"));      /* case-insensitive */
    /* A '/' switches the pattern into full-path mode but is NOT normalized against
       '\' — compare the documented behavior, don't assume it. get_process_name_from_pid
       always reports backslash paths, and the GUI Browse button inserts those. */
    CHECK(match_process_pattern("C:/Apps/app.exe", "C:/Apps/app.exe"));
    CHECK(!match_process_pattern("C:/Apps/app.exe", "C:\\Apps\\app.exe"));
    CHECK(!match_process_pattern("C:\\Apps1\\app.exe", "C:\\Apps2\\app.exe"));   /* same name, other dir */
    CHECK(!match_process_pattern("C:\\Apps\\app.exe", "C:\\Apps\\app.exe.bak"));

    printf("== match_process_pattern: folder prefix via 'dir\\*' ==\n");
    CHECK(match_process_pattern("C:\\Apps\\*", "C:\\Apps\\app.exe"));
    CHECK(match_process_pattern("C:\\Apps\\*", "C:\\Apps\\vendor\\tool.exe"));
    CHECK(!match_process_pattern("C:\\Apps\\*", "C:\\Windows\\System32\\app.exe"));

    printf("== match_process_pattern: basename branch (no separator in pattern) ==\n");
    CHECK(match_process_pattern("app.exe", "C:\\Anywhere\\app.exe"));            /* compat: name matches any path */
    CHECK(match_process_pattern("APP.EXE", "C:\\Anywhere\\app.exe"));
    CHECK(match_process_pattern("app.exe", "app.exe"));                          /* no path in target either */
    CHECK(!match_process_pattern("app.exe", "C:\\Anywhere\\app2.exe"));

    printf("== match_process_pattern: wildcards ==\n");
    CHECK(match_process_pattern("*", "anything.exe"));
    CHECK(match_process_pattern("*app.exe", "C:\\Tools\\myapp.exe"));
    CHECK(match_process_pattern("*app.exe", "myapp.exe"));
    CHECK(match_process_pattern("app*.exe", "C:\\Apps\\appChrome.exe"));
    CHECK(match_process_pattern("*chrome*", "C:\\x\\chrome_proxy.exe"));
    CHECK(match_process_pattern("a*p*e", "apple"));
    CHECK(match_process_pattern("a*p*e", "aple"));           /* second * eats 'l' */
    CHECK(!match_process_pattern("a*p*e", "apx"));           /* no 'e' after 'p' */
    CHECK(!match_process_pattern("app*.exe", "C:\\Apps\\notchrome.exe"));

    printf("== wildcard_match: edge cases ==\n");
    CHECK(wildcard_match("", ""));
    CHECK(!wildcard_match("a", ""));
    CHECK(!wildcard_match("", "a"));
    CHECK(wildcard_match("*", ""));
    CHECK(wildcard_match("*", "anything"));
    CHECK(wildcard_match("***", "x.exe"));
    CHECK(wildcard_match("a*b*c", "aXbYc"));
    CHECK(wildcard_match("*.exe", "tool.EXE"));                                  /* case-insensitive */
    CHECK(wildcard_match("x*y", "xy"));
    CHECK(!wildcard_match("x*y", "xzyq"));

    printf("== match_process_list: ';' / ',' separators, quotes, whitespace ==\n");
    CHECK(match_process_list("chrome.exe; firefox.exe", "C:\\Browsers\\chrome.exe"));
    CHECK(match_process_list("chrome.exe, firefox.exe", "C:\\Browsers\\firefox.exe"));
    CHECK(match_process_list("curl.exe; git.exe", "C:\\Browsers\\opera.exe") == FALSE);
    CHECK(match_process_list(" \"C:\\My Tools\\app.exe\" ; curl.exe ", "C:\\My Tools\\app.exe"));
    CHECK(match_process_list("curl.exe", "C:\\My Tools\\app.exe") == FALSE);
    CHECK(match_process_list("*", "whatever.exe"));
    CHECK(match_process_list(NULL, "whatever.exe"));

    printf("\n%s (%d failure(s))\n", g_failed ? "RED" : "GREEN", g_failed);
    return g_failed ? 1 : 0;
}
