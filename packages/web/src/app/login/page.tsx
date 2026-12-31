"use client";
import { useState, type FormEvent } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Brand } from "@/components/Identity";
import { Preferences } from "@/components/Chrome";
import { Arcs } from "@/components/Arcs";

// The mark at full size: every arc whole, no readings before signing in.
const rings = ["claude", "codex", "antigravity", "glm-cn", "commandcode", "kimi", "grok"].map(
  (service) => ({ id: service, service, value: 1 }),
);

export default function Login() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) {
        window.location.replace("/");
        return;
      }
      setError(
        res.status === 401 ? "访问口令不正确，请重新输入。" : "登录暂不可用，请检查服务配置。",
      );
    } catch {
      setError("无法连接到服务，请检查网络后重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="login">
      <div className="aura" aria-hidden="true" />
      <Arcs rings={rings} plain />
      <Preferences login />
      <form className="login-form" onSubmit={submit}>
        <Brand />
        <div className="login-field">
          <label htmlFor="pass">访问口令</label>
          <div className="secret">
            <input
              id="pass"
              type={show ? "text" : "password"}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setError("");
              }}
              autoFocus
              autoComplete="current-password"
              required
              aria-invalid={!!error}
            />
            <button
              type="button"
              aria-label={show ? "隐藏口令" : "显示口令"}
              onClick={() => setShow(!show)}
              className="icon-btn"
            >
              {show ? <EyeOff /> : <Eye />}
            </button>
          </div>
          {error && (
            <p className="bad" role="alert">
              {error}
            </p>
          )}
        </div>
        <button className="btn primary" disabled={!password || busy}>
          {busy ? "验证中…" : "登录"}
        </button>
        <p>此设备将保持登录 30 天</p>
      </form>
    </main>
  );
}
