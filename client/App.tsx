import { useCallback, useEffect, useRef, useState } from "react";
import {
  Pressable,
  SafeAreaView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { api, ApiError, setToken, type Call } from "./src/api";

const HEARTBEAT_MS = 15_000;
const POLL_MS = 1_000;
const LISTENER_ID = 1;

function formatTime(seconds: number) {
  const mins = String(Math.floor(seconds / 60)).padStart(2, "0");
  const secs = String(seconds % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

function readableError(error: unknown) {
  if (error instanceof ApiError) return error.message.replace(/_/g, " ");
  return "network error";
}

function Button({
  title,
  onPress,
  disabled,
  danger,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={[
        s.btn,
        danger && { backgroundColor: "#c0392b" },
        disabled && { opacity: 0.5 },
      ]}
    >
      <Text style={s.btnText}>{title}</Text>
    </Pressable>
  );
}

function Login({ onDone }: { onDone: (balance: number) => void }) {
  const [phone, setPhone] = useState("+910000000001");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      await work();
    } catch (e) {
      setErr(readableError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={s.card}>
      <Text style={s.h1}>Pulse</Text>
      <TextInput
        style={s.input}
        value={phone}
        onChangeText={setPhone}
        keyboardType="phone-pad"
        editable={!sent}
        autoCapitalize="none"
      />
      {!sent ? (
        <Button
          title="Send OTP"
          disabled={busy}
          onPress={() =>
            run(async () => {
              const r = await api.requestOtp(phone);
              if (r.dev_code) setCode(r.dev_code);
              setSent(true);
            })
          }
        />
      ) : (
        <>
          <TextInput
            style={s.input}
            value={code}
            onChangeText={setCode}
            keyboardType="number-pad"
            placeholder="6-digit code"
            maxLength={6}
          />
          <Button
            title="Verify & log in"
            disabled={busy || code.length !== 6}
            onPress={() =>
              run(async () => {
                const r = await api.verifyOtp(phone, code);
                setToken(r.token);
                onDone(r.balance);
              })
            }
          />
        </>
      )}
      {!!err && <Text style={s.err}>{err}</Text>}
    </View>
  );
}

function Home({
  balance,
  setBalance,
  onCall,
}: {
  balance: number;
  setBalance: (b: number) => void;
  onCall: (call: Call) => void;
}) {
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [err, setErr] = useState("");

  const guarded = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setErr("");
    try {
      await work();
    } catch (e) {
      setErr(readableError(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return (
    <View style={s.card}>
      <Text style={s.label}>Wallet balance</Text>
      <Text style={s.big}>₹{balance}</Text>
      <Button
        title="Top up ₹5 (mock)"
        disabled={busy}
        onPress={() =>
          guarded(async () => setBalance((await api.topUp(5)).balance))
        }
      />
      <View style={{ height: 24 }} />
      <Text style={s.label}>Listener</Text>
      <Text style={s.h2}>Asha · ₹1 / min</Text>
      <Button
        title={busy ? "Connecting…" : "Call Asha"}
        disabled={busy}
        onPress={() =>
          guarded(async () => onCall(await api.startCall(LISTENER_ID)))
        }
      />
      {!!err && <Text style={s.err}>{err}</Text>}
    </View>
  );
}

function InCall({
  initial,
  onFinished,
}: {
  initial: Call;
  onFinished: (finalBalance: number) => void;
}) {
  const [call, setCall] = useState<Call>(initial);
  const [netErr, setNetErr] = useState(false);
  const [ending, setEnding] = useState(false);
  const endLock = useRef(false);
  const done = call.status === "ended";

  const apply = useCallback((call: Call) => {
    setCall(call);
    setNetErr(false);
  }, []);

  useEffect(() => {
    if (done) return;
    const beat = () =>
      api
        .heartbeat(initial.id)
        .then(apply)
        .catch(() => setNetErr(true));
    const poll = () =>
      api
        .getCall(initial.id)
        .then(apply)
        .catch(() => setNetErr(true));
    const hb = setInterval(beat, HEARTBEAT_MS);
    const pl = setInterval(poll, POLL_MS);
    return () => {
      clearInterval(hb);
      clearInterval(pl);
    };
  }, [done, initial.id, apply]);

  const hangUp = async () => {
    if (endLock.current) return;
    endLock.current = true;
    setEnding(true);
    try {
      apply(await api.endCall(call.id));
    } catch {
      setNetErr(true);
      endLock.current = false;
      setEnding(false);
    }
  };

  if (done) {
    const why =
      call.ended_reason === "insufficient_balance"
        ? "Balance ran out"
        : call.ended_reason === "timeout"
          ? "Connection lost"
          : "You hung up";
    return (
      <View style={s.card}>
        <Text style={s.h1}>Call ended</Text>
        <Text style={s.label}>{why}</Text>
        <Text style={s.h2}>
          Duration {formatTime(call.elapsed_seconds)} · Charged ₹{call.charged}
        </Text>
        <Text style={s.h2}>Balance ₹{call.balance}</Text>
        <Button title="Done" onPress={() => onFinished(call.balance)} />
      </View>
    );
  }

  return (
    <View style={s.card}>
      <Text style={s.label}>On call with</Text>
      <Text style={s.h1}>{call.listener.name}</Text>
      <Text style={s.big}>{formatTime(call.elapsed_seconds)}</Text>
      <Text style={s.h2}>
        Balance ₹{call.balance} · ~{formatTime(call.remaining_seconds)} left
      </Text>
      {netErr && (
        <Text style={s.err}>
          Reconnecting… (server will end the call if this lasts)
        </Text>
      )}
      <Button
        title={ending ? "Ending…" : "End call"}
        danger
        disabled={ending}
        onPress={hangUp}
      />
    </View>
  );
}

export default function App() {
  const [authed, setAuthed] = useState(false);
  const [balance, setBalance] = useState(0);
  const [call, setCall] = useState<Call | null>(null);

  return (
    <SafeAreaView style={s.root}>
      {!authed ? (
        <Login
          onDone={(b) => {
            setBalance(b);
            setAuthed(true);
          }}
        />
      ) : call ? (
        <InCall
          initial={call}
          onFinished={(b) => {
            setBalance(b);
            setCall(null);
          }}
        />
      ) : (
        <Home balance={balance} setBalance={setBalance} onCall={setCall} />
      )}
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#f4f5f7",
    justifyContent: "center",
    padding: 20,
  },
  card: {
    width: "100%",
    maxWidth: 420,
    alignSelf: "center",
    backgroundColor: "#fff",
    borderRadius: 16,
    padding: 24,
    gap: 12,
  },
  h1: { fontSize: 28, fontWeight: "700" },
  h2: { fontSize: 17, color: "#333" },
  big: { fontSize: 48, fontWeight: "700", fontVariant: ["tabular-nums"] },
  label: {
    fontSize: 13,
    color: "#777",
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  input: {
    borderWidth: 1,
    borderColor: "#ccd",
    borderRadius: 10,
    padding: 12,
    fontSize: 18,
  },
  btn: {
    backgroundColor: "#2d5bff",
    borderRadius: 12,
    padding: 14,
    alignItems: "center",
  },
  btnText: { color: "#fff", fontSize: 17, fontWeight: "600" },
  err: { color: "#c0392b" },
});
