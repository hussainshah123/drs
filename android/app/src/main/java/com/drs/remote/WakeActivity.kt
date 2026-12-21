package com.drs.remote

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.view.WindowManager

/**
 * A transient, invisible activity that wakes the screen and asks the system to
 * dismiss the keyguard, then finishes immediately. Started by
 * RemoteControlModule.wakeScreen so the operator can see and control the device
 * again after a lock_workstation.
 *
 * It can only dismiss a NON-secure keyguard (swipe to unlock). A secure
 * PIN/pattern/biometric lock cannot be bypassed — the screen wakes but the
 * person at the device must unlock it. That is an OS guarantee, not a bug.
 */
class WakeActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                    WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                    WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD,
            )
        }
        try {
            val km = getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                km.requestDismissKeyguard(this, null)
            }
        } catch (_: Exception) {
            // Best-effort: on a secure lock the OS keeps the keyguard up.
        }
        finish()
    }
}
