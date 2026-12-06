import { Platform } from "react-native";

const baseUrl =
  process.env.EXPO_PUBLIC_API_URL ??
  (Platform.OS === "android"
    ? "http://10.0.2.2:3000"
    : "http://localhost:3000");

export type Call = {
  id: number;
  status: "active" | "ended";
  listener: { id: number; name: string };
  elapsed_seconds: number;
  billed_minutes: number;
  charged: number;
  balance: number;
  remaining_seconds: number;
  ended_reason: "user" | "insufficient_balance" | "timeout" | null;
};

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let sessionToken: string | null = null;
export const setToken = (token: string | null) => {
  sessionToken = token;
};

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(sessionToken ? { authorization: `Bearer ${sessionToken}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new ApiError(res.status, (json as any).error ?? `http_${res.status}`);
  return json as T;
}

export const api = {
  requestOtp: (phone: string) =>
    request<{ dev_code?: string }>("POST", "/auth/otp/request", { phone }),
  verifyOtp: (phone: string, code: string) =>
    request<{ token: string; balance: number }>("POST", "/auth/otp/verify", {
      phone,
      code,
    }),
  wallet: () => request<{ balance: number }>("GET", "/wallet"),
  topUp: (amount: number) =>
    request<{ balance: number }>("POST", "/wallet/topups", { amount }),
  startCall: (listenerId: number) =>
    request<Call>("POST", "/calls", { listener_id: listenerId }),
  getCall: (id: number) => request<Call>("GET", `/calls/${id}`),
  heartbeat: (id: number) => request<Call>("POST", `/calls/${id}/heartbeat`),
  endCall: (id: number) => request<Call>("POST", `/calls/${id}/end`),
};
