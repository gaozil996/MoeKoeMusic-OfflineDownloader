using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

static class Program
{
    const int MAX_MSG = 60 * 1024;
    const int HTTP_PORT_BASE = 57931;
    const int HTTP_PORT_COUNT = 10;
    const string HTTP_TOKEN = "odl-host-8f4d2c91";

    static object WriteLock = new object();
    static object LogLock = new object();

    static void Send(string json)
    {
        try
        {
            byte[] b = Encoding.UTF8.GetBytes(json + "\n");
            if (b.Length > MAX_MSG) return;
            lock (WriteLock)
            {
                Console.Out.WriteLine(json);
                Console.Out.Flush();
            }
        }
        catch { }
    }

    // Same comparison as the `exists` command: the extension is not part of the
    // identity, so a flac already on disk counts for the mp3 of the same name.
    static bool HasStem(string dir, string stem)
    {
        try
        {
            foreach (string f in Directory.GetFiles(dir))
            {
                if (string.Equals(Path.GetFileNameWithoutExtension(f), stem,
                                  StringComparison.OrdinalIgnoreCase)) return true;
            }
        }
        catch { }
        return false;
    }

    // Compare ignoring punctuation and spacing.
    //
    // Kugou is not stable about punctuation: the same track came back as
    // "远走高飞 (独唱版)" when it was downloaded and as "远走高飞（独唱版）)"
    // later, so an exact comparison reported 26 downloaded tracks as missing.
    // The set of characters kept here matches the normaliser the UI uses on the
    // other side of the wire: letters, digits, underscore and CJK.
    static bool IsKeyChar(char c)
    {
        if (c >= 'a' && c <= 'z') return true;
        if (c >= '0' && c <= '9') return true;
        if (c == '_') return true;
        if (c >= '\u4e00' && c <= '\u9fff') return true;
        if (c >= '\u3040' && c <= '\u30ff') return true;
        if (c >= '\uac00' && c <= '\ud7af') return true;
        return false;
    }

    static string LooseKey(string s)
    {
        var sb = new StringBuilder(s.Length);
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            if (c >= 'A' && c <= 'Z') c = (char)(c + 32);
            if (IsKeyChar(c)) sb.Append(c);
        }
        return sb.ToString();
    }

    static bool HasLooseStem(string dir, string want)
    {
        string k = LooseKey(want);
        if (k.Length == 0) return false;
        try
        {
            foreach (string f in Directory.GetFiles(dir))
            {
                if (LooseKey(Path.GetFileNameWithoutExtension(f)) == k) return true;
            }
        }
        catch { }
        return false;
    }

    static string fname2(string p)
    {
        try { return Path.GetFileName(p); } catch { return p; }
    }

    // Windows rejects these outright, and a trailing dot or space silently
    // truncates the name when the file is created. Song titles do contain
    // slashes and colons, so scrub rather than trust the caller.
    static string CleanName(string name)
    {
        if (string.IsNullOrEmpty(name)) return name;
        var sb = new StringBuilder(name.Length);
        char[] bad = new char[] { '<', '>', ':', '"', '/', '\\', '|', '?', '*' };
        for (int i = 0; i < name.Length; i++)
        {
            char c = name[i];
            if (Array.IndexOf(bad, c) >= 0) { sb.Append('_'); continue; }
            if (c < 32) { sb.Append('_'); continue; }
            sb.Append(c);
        }
        string outp = sb.ToString().TrimEnd(' ', '.');
        if (outp.Length == 0) outp = "unknown";
        if (outp.Length > 180) outp = outp.Substring(0, 180);
        return outp;
    }

    // id 原样回显：bridge 可能发数字也可能发字符串，
    // 若按 long 解析，字符串 id 会被静默吞成 0，
    // 回包就永远匹配不上 pending 表（表现为"10 秒未响应"）。
    static string IdJson(string raw)
    {
        if (string.IsNullOrEmpty(raw)) return "0";
        raw = raw.Trim();
        if (raw.Length > 64) raw = raw.Substring(0, 64);
        bool numeric = raw.Length > 0;
        int digits = 0;
        for (int i = 0; i < raw.Length; i++)
        {
            if ((raw[i] == '-' || raw[i] == '+') && i == 0) continue;
            if (raw[i] >= '0' && raw[i] <= '9') { digits++; continue; }
            numeric = false;
            break;
        }
        if (numeric && digits > 0) return raw;
        return "\"" + Esc(raw) + "\"";
    }

    static void Reply(string id, bool ok, string msg, string path, long bytes)
    {
        Send("{\"id\":" + IdJson(id) + ",\"ok\":" + (ok ? "true" : "false")
             + ",\"msg\":\"" + Esc(msg) + "\""
             + ",\"path\":\"" + Esc(path) + "\""
             + ",\"bytes\":" + bytes + "}");
    }

    static string EvStart(string id) { return "{\"id\":" + IdJson(id) + ",\"event\":\"start\"}"; }

    static string EvProgress(string id, long received, long total, long pct)
    {
        return "{\"id\":" + IdJson(id) + ",\"event\":\"progress\",\"received\":" + received
             + ",\"total\":" + total + ",\"percent\":" + pct + "}";
    }

    static string Esc(string s)
    {
        if (s == null) return "";
        var sb = new StringBuilder();
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 32) sb.Append(' ');
                    else sb.Append(c);
                    break;
            }
        }
        return sb.ToString();
    }

    static string GetStr(Dictionary<string, string> d, string k, string def)
    {
        string v;
        return d.TryGetValue(k, out v) && v != null ? v : def;
    }

    /*
    A minimal JSON reader that actually understands nesting.

    The previous hand-rolled parser only walked top-level key/value pairs. The
    messages that arrive are wrapped:
        {"type":"message","payload":{"id":"...","cmd":"download",...}}
    so it read "payload" and swallowed the whole nested object as one opaque
    blob. Every real field -- id, cmd, url, dest -- came back missing, which
    is why the host logged "id=<none>" and no reply ever matched the pending
    request.

    This reader walks the text properly: it descends into objects and arrays,
    tracks nesting depth, and unescapes strings including \uXXXX. It also
    reads UTF-8 correctly, so CJK filenames survive. Before this, Chinese
    titles arrived as mojibake and got written out as garbage names.
*/

    class JsonVal
    {
        public string Str;
        public Dictionary<string, JsonVal> Obj;
        public List<JsonVal> Arr;
    }

    class JsonReader
    {
        readonly string s;
        int i;

        public JsonReader(string text) { s = text; i = 0; }

        public JsonVal Read()
        {
            SkipWs();
            return ReadValue();
        }

        void SkipWs()
        {
            while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n')) i++;
        }

        JsonVal ReadValue()
        {
            SkipWs();
            if (i >= s.Length) return null;
            char c = s[i];
            if (c == '{') return ReadObject();
            if (c == '[') return ReadArray();
            if (c == '"')
            {
                var v = new JsonVal();
                v.Str = ReadString();
                return v;
            }
            // bare literal: number, true, false, null
            int start = i;
            while (i < s.Length && s[i] != ',' && s[i] != '}' && s[i] != ']'
                   && s[i] != ' ' && s[i] != '\t' && s[i] != '\r' && s[i] != '\n') i++;
            var lit = new JsonVal();
            lit.Str = s.Substring(start, i - start);
            return lit;
        }

        JsonVal ReadObject()
        {
            var v = new JsonVal();
            v.Obj = new Dictionary<string, JsonVal>();
            i++;   // past '{'
            while (i < s.Length)
            {
                SkipWs();
                if (i >= s.Length) break;
                if (s[i] == '}') { i++; break; }
                if (s[i] == ',') { i++; continue; }
                if (s[i] != '"') { i++; continue; }   // skip junk
                string key = ReadString();
                SkipWs();
                if (i < s.Length && s[i] == ':') i++;
                JsonVal child = ReadValue();
                v.Obj[key] = child;
            }
            return v;
        }

        JsonVal ReadArray()
        {
            var v = new JsonVal();
            v.Arr = new List<JsonVal>();
            i++;   // past '['
            while (i < s.Length)
            {
                SkipWs();
                if (i >= s.Length) break;
                if (s[i] == ']') { i++; break; }
                if (s[i] == ',') { i++; continue; }
                v.Arr.Add(ReadValue());
            }
            return v;
        }

        string ReadString()
        {
            var sb = new StringBuilder();
            i++;   // past opening quote
            while (i < s.Length)
            {
                char c = s[i];
                if (c == '"') { i++; break; }
                if (c == '\\' && i + 1 < s.Length)
                {
                    char e = s[i + 1];
                    if (e == 'n') { sb.Append('\n'); i += 2; continue; }
                    if (e == 'r') { sb.Append('\r'); i += 2; continue; }
                    if (e == 't') { sb.Append('\t'); i += 2; continue; }
                    if (e == 'b') { sb.Append('\b'); i += 2; continue; }
                    if (e == 'f') { sb.Append('\f'); i += 2; continue; }
                    if (e == 'u' && i + 5 < s.Length)
                    {
                        int cp;
                        if (int.TryParse(s.Substring(i + 2, 4),
                                NumberStyles.HexNumber, CultureInfo.InvariantCulture, out cp))
                        {
                            sb.Append((char)cp);
                            i += 6;
                            continue;
                        }
                    }
                    if (e == '\\') { sb.Append('\\'); i += 2; continue; }
                    if (e == '"') { sb.Append('"'); i += 2; continue; }
                    if (e == '/') { sb.Append('/'); i += 2; continue; }
                    sb.Append(e);
                    i += 2;
                    continue;
                }
                sb.Append(c);
                i++;
            }
            return sb.ToString();
        }
    }

    static JsonVal Find(JsonVal root, string key)
    {
        if (root == null || root.Obj == null) return null;
        JsonVal v;
        return root.Obj.TryGetValue(key, out v) ? v : null;
    }

    static string StrOf(JsonVal v)
    {
        if (v == null) return "";
        if (v.Str != null) return v.Str;
        return "";
    }

    // Turn transport exceptions into something worth showing a user. A bare
    // "远程服务器返回错误: (403) 已禁止。" does not say WHICH stage failed or
    // that it was retried three times.
    static string Describe(Exception ex)
    {
        try
        {
            var wex = ex as WebException;
            if (wex != null)
            {
                var hr = wex.Response as HttpWebResponse;
                if (hr != null)
                {
                    int code = (int)hr.StatusCode;
                    string why;
                    switch (code)
                    {
                        case 403: why = "无访问权限（该曲目需要会员或受地区限制）"; break;
                        case 404: why = "地址已失效（重新取流再试）"; break;
                        case 416: why = "地址范围无效"; break;
                        case 429: why = "请求过于频繁，被限流"; break;
                        case 503: why = "服务器繁忙"; break;
                        default: why = hr.StatusDescription; break;
                    }
                    hr.Close();
                    return "HTTP " + code + " " + (why == null ? "" : why);
                }
                switch (wex.Status)
                {
                    case WebExceptionStatus.Timeout: return "连接超时";
                    case WebExceptionStatus.ConnectFailure: return "连不上服务器";
                    case WebExceptionStatus.ReceiveFailure: return "接收中断";
                    case WebExceptionStatus.SendFailure: return "发送失败";
                    case WebExceptionStatus.NameResolutionFailure: return "域名解析失败";
                    case WebExceptionStatus.TrustFailure: return "证书校验失败";
                    default: return wex.Message;
                }
            }
            if (ex is IOException) return "网络中断: " + ex.Message;
            return ex.Message;
        }
        catch { return ex.Message; }
    }

    static void HostLog(string msg)
    {
        try
        {
            lock (LogLock)
            {
                string dir = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData) + "\\moekoemusic";
                string p = dir + "\\_odl_host_debug.log";
                FileStream fs = new FileStream(p, FileMode.Append, FileAccess.Write,
                                               FileShare.ReadWrite | FileShare.Delete);
                try
                {
                    var bytes = Encoding.UTF8.GetBytes(
                        "[" + DateTime.Now.ToString("HH:mm:ss.fff") + "] " + msg + Environment.NewLine);
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush();
                }
                finally { fs.Dispose(); }
            }
        }
        catch { }
    }

    static void Main()
    {
        // The bridge writes UTF-8. Without this the console decodes with the
        // system codepage (GBK here), turning every CJK filename into mojibake.
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        try { Console.InputEncoding = new UTF8Encoding(false); } catch { }

        try
        {
            ServicePointManager.SecurityProtocol =
                SecurityProtocolType.Tls12 | SecurityProtocolType.Tls11 | SecurityProtocolType.Tls;
            ServicePointManager.DefaultConnectionLimit = 32;
            ServicePointManager.Expect100Continue = false;
        }
        catch { }

        Thread httpThread = new Thread(HttpLoop);
        httpThread.IsBackground = true;
        httpThread.Start();

        Send("{\"type\":\"hello\",\"host\":\"offline-dl-saver\"}");
        HostLog("HOST STARTED pid=" + Process.GetCurrentProcess().Id);

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;
            if (line.Length > 900) HostLog("STDIN(long) " + line.Substring(0, 900));
            else HostLog("STDIN " + line);

            JsonVal root;
            try { root = new JsonReader(line).Read(); }
            catch (Exception ex)
            {
                HostLog("  !! JSON parse failed: " + ex.Message);
                continue;
            }

            // Messages arrive wrapped: {"type":"message","payload":{...}}
            // Take the payload when present, otherwise read the top level.
            JsonVal body = Find(root, "payload");
            if (body == null || body.Obj == null) body = root;

            string id = StrOf(Find(body, "id"));
            string cmd = StrOf(Find(body, "cmd"));
            HostLog("  -> cmd=" + cmd + " id=" + (string.IsNullOrEmpty(id) ? "<none>" : id));

            try
            {
                if (cmd == "ping")
                {
                    Reply(id, true, "pong", "", 0);
                }
                else if (cmd == "download")
                {
                    string url = StrOf(Find(body, "url"));
                    string dest = StrOf(Find(body, "dest"));
                    string dir = StrOf(Find(body, "dir"));
                    DownloadOutcome outcome = RunDownload(id, url, dest, dir, delegate(string outLine) { Send(outLine); return true; });
                    Reply(id, outcome.ok, outcome.msg, outcome.path, outcome.bytes);
                    if (outcome.ok) HostLog("DONE " + fname2(outcome.path) + " bytes=" + outcome.bytes);
                }
                else if (cmd == "ping_all")
                {
                    Reply(id, true, "pong", "", 0);
                }
                else if (cmd == "check")
                {
                    // Membership over a batch of candidate names.
                    //
                    // Returning the whole folder in one reply was the obvious
                    // design and it does not survive contact with the app: a
                    // few hundred CJK filenames come to ~17 KB and the reply
                    // never arrives, so the caller only sees a silent timeout.
                    // Small batches keep both directions well under whatever
                    // the transport actually accepts.
                    string cDir = StrOf(Find(body, "dir"));
                    JsonVal names = Find(body, "names");
                    var hits = new StringBuilder("[");
                    int n = 0;
                    bool okDir = !string.IsNullOrEmpty(cDir) && Directory.Exists(cDir);
                    if (okDir && names != null && names.Arr != null)
                    {
                        for (int i = 0; i < names.Arr.Count && n < 200; i++)
                        {
                            string want = StrOf(names.Arr[i]);
                            if (string.IsNullOrEmpty(want)) continue;
                            if (!HasLooseStem(cDir, want)) continue;
                            if (n > 0) hits.Append(',');
                            hits.Append(i);
                            n++;
                        }
                    }
                    hits.Append(']');
                    Send("{\"id\":" + IdJson(id) + ",\"ok\":true,\"have\":" + hits + "}");
                }
                else if (cmd == "exists")
                {
                    // Ask the host, not a browser-side cache. Only the process
                    // that owns the folder can say for sure what is in it, and
                    // an index in localStorage is exactly the sort of thing
                    // that gets cleared and then quietly re-downloads
                    // gigabytes the user already has on disk.
                    //
                    // Matched by stem, ignoring the extension: the question
                    // being asked is "is this track already in the folder",
                    // and the container depends on which bitrate was fetched.
                    // Callers that want a specific container re-fetching at a
                    // different quality just un-tick the skip checkbox.
                    string exDir = StrOf(Find(body, "dir"));
                    string exName = CleanName(StrOf(Find(body, "dest")));
                    bool found = false;
                    if (!string.IsNullOrEmpty(exDir) && !string.IsNullOrEmpty(exName))
                    {
                        try
                        {
                            string stem = Path.GetFileNameWithoutExtension(exName);
                            if (Directory.Exists(exDir))
                            {
                                // Compared by hand rather than with
                                // Directory.GetFiles(stem + ".*"): a stem
                                // containing [ ] ? or * is a glob to GetFiles
                                // and would match the wrong file.
                                foreach (string f in Directory.GetFiles(exDir))
                                {
                                    if (string.Equals(
                                            Path.GetFileNameWithoutExtension(f),
                                            stem, StringComparison.OrdinalIgnoreCase))
                                    {
                                        found = true;
                                        break;
                                    }
                                }
                            }
                        }
                        catch { found = false; }
                    }
                    Send("{\"id\":" + IdJson(id) + ",\"ok\":true,\"exists\":" +
                         (found ? "true" : "false") + "}");
                }
                else
                {
                    Reply(id, false, "未知命令: " + cmd, "", 0);
                }
            }
            catch (Exception ex)
            {
                Reply(id, false, ex.Message, "", 0);
            }
        }
    }

    class DownloadOutcome
    {
        public bool ok;
        public string msg = "";
        public string path = "";
        public long bytes = 0;
    }

    class ClientGoneException : Exception { }

    static bool EmitMaybe(Func<string, bool> emit, string line)
    {
        try { return emit == null ? true : emit(line); }
        catch { return false; }
    }

    static DownloadOutcome RunDownload(string id, string url, string destRaw, string dir, Func<string, bool> emit)
    {
        DownloadOutcome o = new DownloadOutcome();
        if (string.IsNullOrEmpty(url)) { o.msg = "url 不能为空"; return o; }
        if (string.IsNullOrEmpty(destRaw)) { o.msg = "dest 不能为空"; return o; }
        string dest = CleanName(destRaw);

        if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
        {
            try { Directory.CreateDirectory(dir); }
            catch (Exception ex) { o.msg = "建目录失败: " + ex.Message; return o; }
        }

        string full = Path.IsPathRooted(dest) ? dest : Path.Combine(dir ?? "", dest);
        string dirn = Path.GetDirectoryName(full);
        if (!string.IsNullOrEmpty(dirn) && !Directory.Exists(dirn))
        {
            try { Directory.CreateDirectory(dirn); }
            catch (Exception ex) { o.msg = "建目录失败: " + ex.Message; return o; }
        }

        if (!EmitMaybe(emit, EvStart(id))) { o.msg = "连接已断开"; return o; }

        // Write to a sidecar first and rename on success. An interrupted
        // transfer keeps the partial file so the next attempt can resume
        // with Range instead of throwing away tens of megabytes.
        string part = full + ".part";
        long total = 0;
        bool ok = false;
        string lastErr = "";
        const int MAX_ATTEMPTS = 4;

        for (int attempt = 1; attempt <= MAX_ATTEMPTS && !ok; attempt++)
        {
            try
            {
                if (attempt > 1)
                {
                    EmitMaybe(emit, EvProgress(id, 0, 0, 0));
                    HostLog("  retry " + attempt + "/" + MAX_ATTEMPTS + " for " + id);
                    Thread.Sleep(300 * attempt);
                }

                long existing = 0;
                try { if (File.Exists(part)) existing = new FileInfo(part).Length; } catch { existing = 0; }
                if (existing < 0) existing = 0;

                var req = (HttpWebRequest)WebRequest.Create(url);
                req.UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                             + "(KHTML, like Gecko) Chrome/126.0 Safari/537.36";
                try { req.Headers["Accept-Language"] = "zh-CN,zh;q=0.9"; } catch { }
                try { req.Referer = "http://www.kugou.com/"; } catch { }
                req.AutomaticDecompression = DecompressionMethods.None;
                req.KeepAlive = true;
                req.Pipelined = false;
                req.Timeout = 15000;
                req.ReadWriteTimeout = 20000;
                req.AllowAutoRedirect = true;
                req.MaximumAutomaticRedirections = 8;
                if (existing > 0) req.AddRange(existing);

                HttpWebResponse resp;
                try
                {
                    resp = (HttpWebResponse)req.GetResponse();
                }
                catch (WebException wex)
                {
                    var hr = wex.Response as HttpWebResponse;
                    if (hr != null)
                    {
                        if (hr.StatusCode == HttpStatusCode.RequestedRangeNotSatisfiable)
                        {
                            try { hr.Close(); } catch { }
                            try { if (File.Exists(part)) File.Delete(part); } catch { }
                            lastErr = "续传范围失效，重新下载";
                            continue;
                        }
                        lastErr = "HTTP " + (int)hr.StatusCode + " " + hr.StatusCode;
                        try { hr.Close(); } catch { }
                    }
                    else lastErr = wex.Message;
                    throw;
                }

                bool resumed = existing > 0 && resp.StatusCode == HttpStatusCode.PartialContent;
                if (!resumed) existing = 0;
                long contentLen = resp.ContentLength;
                long declared = contentLen >= 0 ? existing + contentLen : 0;
                total = existing;
                EmitMaybe(emit, EvProgress(id, total, declared, declared > 0 ? (total * 100 / declared) : 0));

                using (var rs = resp.GetResponseStream())
                using (var fs = new FileStream(part, resumed ? FileMode.Append : FileMode.Create,
                                               FileAccess.Write, FileShare.None, 131072))
                {
                    byte[] buf = new byte[131072];
                    int n;
                    long lastReport = total;
                    long lastClock = 0;
                    var clock = Stopwatch.StartNew();
                    while ((n = rs.Read(buf, 0, buf.Length)) > 0)
                    {
                        fs.Write(buf, 0, n);
                        total += n;
                        if (total - lastReport >= 262144 || clock.ElapsedMilliseconds - lastClock >= 350)
                        {
                            lastReport = total;
                            lastClock = clock.ElapsedMilliseconds;
                            long pct = declared > 0 ? (total * 100 / declared) : 0;
                            if (!EmitMaybe(emit, EvProgress(id, total, declared, pct)))
                                throw new ClientGoneException();
                        }
                    }
                    fs.Flush();
                }
                resp.Close();

                if (contentLen >= 0 && total < existing + contentLen)
                    throw new IOException("连接中断，只收到 " + total + "/" + (existing + contentLen) + " 字节");

                if (total == 0) { lastErr = "下载内容为空"; break; }

                try { if (File.Exists(full)) File.Delete(full); } catch { }
                File.Move(part, full);
                ok = true;
                EmitMaybe(emit, EvProgress(id, total, total, 100));
            }
            catch (ClientGoneException)
            {
                lastErr = "客户端已断开";
                break;
            }
            catch (Exception ex)
            {
                lastErr = Describe(ex);
                HostLog("  attempt " + attempt + "/" + MAX_ATTEMPTS + " failed: " + lastErr + " id=" + id);
            }
        }

        if (!ok)
        {
            try { if (File.Exists(part)) File.Delete(part); } catch { }
            o.msg = "下载失败（重试 " + MAX_ATTEMPTS + " 次）: " + lastErr;
            o.bytes = total;
            return o;
        }
        if (total == 0)
        {
            try { File.Delete(full); } catch { }
            o.msg = "下载内容为空";
            return o;
        }

        o.ok = true;
        o.msg = "ok";
        o.path = full;
        o.bytes = total;
        return o;
    }

    static bool CheckExists(string exDir, string destRaw)
    {
        if (string.IsNullOrEmpty(exDir) || string.IsNullOrEmpty(destRaw)) return false;
        try
        {
            string exName = CleanName(destRaw);
            string stem = Path.GetFileNameWithoutExtension(exName);
            if (Directory.Exists(exDir))
            {
                foreach (string f in Directory.GetFiles(exDir))
                {
                    if (string.Equals(Path.GetFileNameWithoutExtension(f), stem, StringComparison.OrdinalIgnoreCase))
                        return true;
                }
            }
        }
        catch { }
        return false;
    }

    static HashSet<string> BuildLooseSet(string dir)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
            {
                foreach (string f in Directory.GetFiles(dir))
                    set.Add(LooseKey(Path.GetFileNameWithoutExtension(f)));
            }
        }
        catch { }
        return set;
    }

    static void WriteHttpJson(NetworkStream ns, int code, string status, string json)
    {
        byte[] body = Encoding.UTF8.GetBytes(json);
        StringBuilder h = new StringBuilder();
        h.Append("HTTP/1.1 ").Append(code).Append(" ").Append(status).Append("\r\n");
        h.Append("Access-Control-Allow-Origin: *\r\n");
        h.Append("Access-Control-Allow-Headers: content-type, x-odl-token\r\n");
        h.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
        h.Append("Access-Control-Max-Age: 600\r\n");
        h.Append("Content-Type: application/json; charset=utf-8\r\n");
        h.Append("Cache-Control: no-store\r\n");
        h.Append("Content-Length: ").Append(body.Length).Append("\r\n");
        h.Append("Connection: close\r\n\r\n");
        byte[] head = Encoding.ASCII.GetBytes(h.ToString());
        ns.Write(head, 0, head.Length);
        if (body.Length > 0) ns.Write(body, 0, body.Length);
        ns.Flush();
    }

    static void WriteHttpStreamHead(NetworkStream ns)
    {
        StringBuilder h = new StringBuilder();
        h.Append("HTTP/1.1 200 OK\r\n");
        h.Append("Access-Control-Allow-Origin: *\r\n");
        h.Append("Access-Control-Allow-Headers: content-type, x-odl-token\r\n");
        h.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
        h.Append("Access-Control-Max-Age: 600\r\n");
        h.Append("Content-Type: application/x-ndjson; charset=utf-8\r\n");
        h.Append("Cache-Control: no-store\r\n");
        h.Append("Transfer-Encoding: chunked\r\n");
        h.Append("Connection: close\r\n\r\n");
        byte[] head = Encoding.ASCII.GetBytes(h.ToString());
        ns.Write(head, 0, head.Length);
        ns.Flush();
    }

    static Func<string, bool> MakeChunkEmitter(NetworkStream ns)
    {
        return delegate(string line)
        {
            try
            {
                byte[] b = Encoding.UTF8.GetBytes(line + "\n");
                byte[] pre = Encoding.ASCII.GetBytes(b.Length.ToString("x") + "\r\n");
                ns.Write(pre, 0, pre.Length);
                ns.Write(b, 0, b.Length);
                ns.Write(new byte[] { 13, 10 }, 0, 2);
                ns.Flush();
                return true;
            }
            catch { return false; }
        };
    }

    static void WriteHttpStreamEnd(NetworkStream ns)
    {
        try
        {
            byte[] end = Encoding.ASCII.GetBytes("0\r\n\r\n");
            ns.Write(end, 0, end.Length);
            ns.Flush();
        }
        catch { }
    }

    static bool ReadHttpRequest(NetworkStream ns, out string method, out string path, out Dictionary<string, string> headers, out byte[] body)
    {
        method = ""; path = ""; headers = new Dictionary<string, string>(); body = new byte[0];
        try
        {
            var ms = new MemoryStream();
            int state = 0;
            while (ms.Length < 65536)
            {
                int b = ns.ReadByte();
                if (b < 0) return false;
                ms.WriteByte((byte)b);
                if (state == 0 && b == 13) state = 1;
                else if (state == 1 && b == 10) state = 2;
                else if (state == 2 && b == 13) state = 3;
                else if (state == 3 && b == 10) break;
                else state = (b == 13) ? 1 : 0;
            }
            string head = Encoding.ASCII.GetString(ms.ToArray());
            int firstEnd = head.IndexOf("\r\n");
            if (firstEnd <= 0) return false;
            string[] first = head.Substring(0, firstEnd).Split(' ');
            if (first.Length < 2) return false;
            method = first[0].ToUpperInvariant();
            path = first[1];
            int q = path.IndexOf('?');
            if (q >= 0) path = path.Substring(0, q);
            string[] lines = head.Split(new string[] { "\r\n" }, StringSplitOptions.None);
            for (int i = 1; i < lines.Length; i++)
            {
                int c = lines[i].IndexOf(':');
                if (c <= 0) continue;
                headers[lines[i].Substring(0, c).Trim().ToLowerInvariant()] = lines[i].Substring(c + 1).Trim();
            }
            int len = 0;
            string cl;
            if (headers.TryGetValue("content-length", out cl)) int.TryParse(cl, out len);
            if (len > 1024 * 1024) return false;
            if (len > 0)
            {
                body = new byte[len];
                int got = 0;
                while (got < len)
                {
                    int n = ns.Read(body, got, len - got);
                    if (n <= 0) return false;
                    got += n;
                }
            }
            return true;
        }
        catch { return false; }
    }

    static void HandleHttpClient(TcpClient client)
    {
        NetworkStream ns = null;
        try
        {
            client.NoDelay = true;
            client.ReceiveTimeout = 20000;
            client.SendTimeout = 60000;
            ns = client.GetStream();
            string method, path;
            Dictionary<string, string> headers;
            byte[] bodyBytes;
            if (!ReadHttpRequest(ns, out method, out path, out headers, out bodyBytes)) return;

            if (method == "OPTIONS")
            {
                WriteHttpJson(ns, 204, "No Content", "");
                return;
            }

            string token;
            headers.TryGetValue("x-odl-token", out token);
            if (token != HTTP_TOKEN)
            {
                WriteHttpJson(ns, 403, "Forbidden", "{\"ok\":false,\"msg\":\"forbidden\"}");
                return;
            }

            if (method == "GET" && path == "/ping")
            {
                WriteHttpJson(ns, 200, "OK", "{\"ok\":true,\"running\":true,\"authorized\":true,\"version\":\"1.4.0\"}");
                return;
            }

            if (method == "POST" && path == "/exists")
            {
                string bodyText = Encoding.UTF8.GetString(bodyBytes);
                JsonVal root = new JsonReader(bodyText).Read();
                string dir = StrOf(Find(root, "dir"));
                string dest = StrOf(Find(root, "dest"));
                bool found = CheckExists(dir, dest);
                WriteHttpJson(ns, 200, "OK", "{\"ok\":true,\"exists\":" + (found ? "true" : "false") + "}");
                return;
            }

            if (method == "POST" && path == "/check")
            {
                string bodyText = Encoding.UTF8.GetString(bodyBytes);
                JsonVal root = new JsonReader(bodyText).Read();
                string dir = StrOf(Find(root, "dir"));
                JsonVal names = Find(root, "names");
                var set = BuildLooseSet(dir);
                var hits = new StringBuilder("[");
                int n = 0;
                if (names != null && names.Arr != null)
                {
                    for (int i = 0; i < names.Arr.Count && i < 1000; i++)
                    {
                        string want = StrOf(names.Arr[i]);
                        if (string.IsNullOrEmpty(want)) continue;
                        string cleaned = CleanName(want);
                        string key = LooseKey(Path.GetFileNameWithoutExtension(cleaned));
                        if (key.Length == 0 || !set.Contains(key)) continue;
                        if (n > 0) hits.Append(',');
                        hits.Append(i);
                        n++;
                    }
                }
                hits.Append(']');
                WriteHttpJson(ns, 200, "OK", "{\"ok\":true,\"have\":" + hits.ToString() + "}");
                return;
            }

            if (method == "POST" && path == "/download")
            {
                string bodyText = Encoding.UTF8.GetString(bodyBytes);
                JsonVal root = new JsonReader(bodyText).Read();
                string id = StrOf(Find(root, "id"));
                string url = StrOf(Find(root, "url"));
                string dest = StrOf(Find(root, "dest"));
                string dir = StrOf(Find(root, "dir"));
                if (string.IsNullOrEmpty(url) || string.IsNullOrEmpty(dest))
                {
                    WriteHttpJson(ns, 400, "Bad Request", "{\"ok\":false,\"msg\":\"url/dest required\"}");
                    return;
                }
                if (string.IsNullOrEmpty(id)) id = "h" + DateTime.Now.Ticks;
                WriteHttpStreamHead(ns);
                Func<string, bool> emit = MakeChunkEmitter(ns);
                DownloadOutcome outcome = RunDownload(id, url, dest, dir, emit);
                string final = "{\"ok\":" + (outcome.ok ? "true" : "false")
                    + ",\"msg\":\"" + Esc(outcome.msg) + "\""
                    + ",\"path\":\"" + Esc(outcome.path) + "\""
                    + ",\"bytes\":" + outcome.bytes + "}";
                emit(final);
                WriteHttpStreamEnd(ns);
                if (outcome.ok) HostLog("DONE " + fname2(outcome.path) + " bytes=" + outcome.bytes);
                return;
            }

            WriteHttpJson(ns, 404, "Not Found", "{\"ok\":false,\"msg\":\"not found\"}");
        }
        catch (Exception ex)
        {
            HostLog("HTTP handler error: " + ex.Message);
        }
        finally
        {
            try { if (ns != null) ns.Dispose(); } catch { }
            try { client.Close(); } catch { }
        }
    }

    static void HttpLoop()
    {
        TcpListener listener = null;
        for (int i = 0; i < HTTP_PORT_COUNT; i++)
        {
            int port = HTTP_PORT_BASE + i;
            try
            {
                var l = new TcpListener(IPAddress.Loopback, port);
                l.Start();
                listener = l;
                HostLog("HTTP LISTEN 127.0.0.1:" + port);
                break;
            }
            catch (Exception ex)
            {
                HostLog("HTTP bind failed " + port + ": " + ex.Message);
            }
        }
        if (listener == null) return;
        while (true)
        {
            try
            {
                TcpClient client = listener.AcceptTcpClient();
                ThreadPool.QueueUserWorkItem(delegate(object state) { HandleHttpClient((TcpClient)state); }, client);
            }
            catch (Exception ex)
            {
                HostLog("HTTP accept error: " + ex.Message);
                Thread.Sleep(100);
            }
        }
    }
}