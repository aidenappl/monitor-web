"use client";

import { Toaster } from "react-hot-toast";

export function ToastProvider() {
    return (
        <Toaster
            position="bottom-right"
            // react-hot-toast's default 16px inset, plus the home indicator and
            // (landscape) the sensor housing on an installed iPhone app.
            containerStyle={{
                top: "calc(16px + var(--safe-t))",
                right: "calc(16px + var(--safe-r))",
                bottom: "calc(16px + var(--safe-b))",
                left: "calc(16px + var(--safe-l))",
            }}
            toastOptions={{
                style: {
                    background: "var(--background)",
                    color: "var(--foreground)",
                    border: "1px solid #27272a",
                    borderRadius: "8px",
                    fontSize: "13px",
                },
                success: {
                    iconTheme: { primary: "#22c55e", secondary: "var(--background)" },
                },
                error: {
                    iconTheme: { primary: "#ef4444", secondary: "var(--background)" },
                },
            }}
        />
    );
}
