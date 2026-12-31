package com.rohan.localshare.service

import android.animation.ValueAnimator
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.TextUtils
import android.transition.ChangeBounds
import android.transition.Fade
import android.transition.TransitionManager
import android.transition.TransitionSet
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.view.animation.AccelerateDecelerateInterpolator
import android.view.animation.OvershootInterpolator
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.rohan.localshare.R

/**
 * Camera-cutout Dynamic Bar overlay hosted inside TransferForegroundService.
 *
 * Compact state: OLED pitch-black pill aligned directly around the hardware front-camera
 * punch-hole with left wing (direction + exact %), center cutout gap sized from
 * DisplayCutout.boundingRects, and right wing (smooth circular progress ring).
 *
 * Expanded state: Sleek dark card morphing smoothly beneath the camera hole showing file icon,
 * filename, transferred/total bytes, animated waveform bars, live speed, exact full-width
 * progress bar with percentage & ETA, and Open / Cancel action pills.
 *
 * Pure Android Views (no Jetpack Compose) to avoid LifecycleOwner crashes inside Services.
 */
class DynamicIslandOverlayManager(
    context: Context,
    private val onCancelClicked: () -> Unit
) {

    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val windowManager = appContext.getSystemService(Context.WINDOW_SERVICE) as? WindowManager

    private var rootView: FrameLayout? = null
    private var collapsedPill: LinearLayout? = null
    private var expandedCard: LinearLayout? = null
    private var layoutParams: WindowManager.LayoutParams? = null

    private var pillIcon: ImageView? = null
    private var pillPercentText: TextView? = null
    private var pillRingView: CircularProgressRingView? = null

    private var cardBadgeBg: GradientDrawable? = null
    private var cardIcon: ImageView? = null
    private var cardTitleText: TextView? = null
    private var cardSubtitleText: TextView? = null
    private var cardSpeedText: TextView? = null
    private var cardWaveformView: TransferWaveformView? = null
    private var cardProgressTrack: SmoothProgressBarView? = null
    private var cardPercentText: TextView? = null
    private var cardEtaText: TextView? = null

    private var isShowing = false
    private var isExpanded = false
    @Volatile private var isTerminalDismissPending = false
    private var onTerminalDismissed: (() -> Unit)? = null
    private var lastUpdateAtMs = 0L
    private var lastPercent = -1
    private var lastDirection = "send"

    @Volatile var lastError: String? = null
        private set

    private val autoCollapseRunnable = Runnable {
        if (isShowing && isExpanded) {
            setExpanded(false)
        }
    }

    private val autoDismissRunnable = Runnable {
        dismissImmediatelyInternal()
    }

    fun canDrawOverlays(): Boolean {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(appContext)
    }

    fun isOverlayVisible(): Boolean = isShowing

    fun hasPendingTerminalDismiss(): Boolean = isTerminalDismissPending

    fun showOrUpdate(
        title: String,
        content: String,
        progress: Int,
        direction: String = "send"
    ) {
        val parsed = parseContentFallback(title, content)
        showOrUpdateRich(
            title = title,
            fileName = parsed.fileName,
            detailText = parsed.detail,
            progress = progress,
            direction = direction,
            speedText = parsed.speed,
            etaText = parsed.eta
        )
    }

    fun showOrUpdateRich(
        title: String,
        fileName: String,
        detailText: String,
        progress: Int,
        direction: String = "send",
        speedText: String = "",
        etaText: String = ""
    ) {
        val clamped = if (progress in 0..100) progress else 0
        val now = System.currentTimeMillis()
        val isBoundary = clamped == 0 || clamped == 100
        if (isShowing && !isBoundary && now - lastUpdateAtMs < 80L && clamped == lastPercent) {
            return
        }
        lastUpdateAtMs = now
        lastPercent = clamped
        lastDirection = direction

        mainHandler.post {
            mainHandler.removeCallbacks(autoDismissRunnable)
            if (!canDrawOverlays()) {
                return@post
            }
            if (!isShowing) {
                attachOverlay()
            }
            if (!isShowing) return@post

            val isReceive = direction == "receive"
            val accent = if (isReceive) Color.parseColor(COLOR_RECEIVE) else Color.parseColor(COLOR_SEND)
            val accentEnd = if (isReceive) Color.parseColor(COLOR_RECEIVE_END) else Color.parseColor(COLOR_SEND_END)
            val badgeFill = if (isReceive) Color.parseColor("#2610B981") else Color.parseColor("#263B82F6")

            pillIcon?.setImageResource(
                if (isReceive) R.drawable.ic_stat_localshare else R.drawable.ic_stat_localshare
            )
            pillIcon?.imageTintList = ColorStateList.valueOf(accent)
            pillPercentText?.text = "$clamped%"
            pillPercentText?.setTextColor(Color.WHITE)
            pillRingView?.setState(clamped, accent, indeterminate = progress < 0)

            cardBadgeBg?.setColor(badgeFill)
            cardIcon?.imageTintList = ColorStateList.valueOf(accentEnd)
            cardTitleText?.text = fileName.ifBlank { title.ifBlank { "LocalShare Transfer" } }
            cardSubtitleText?.text = detailText.ifBlank {
                if (isReceive) "Receiving over local network" else "Sending over local network"
            }
            cardSpeedText?.text = speedText
            cardSpeedText?.setTextColor(accentEnd)
            cardWaveformView?.setAccentColor(accentEnd)
            cardWaveformView?.setAnimating(clamped < 100)
            cardProgressTrack?.setProgress(clamped, accent, accentEnd)
            cardPercentText?.text = "$clamped%"
            cardEtaText?.text = etaText.ifBlank { if (clamped >= 100) "Verifying…" else "" }
        }
    }

    fun showTerminal(success: Boolean, label: String, onDismissed: (() -> Unit)? = null) {
        isTerminalDismissPending = true
        onTerminalDismissed = onDismissed
        mainHandler.post {
            mainHandler.removeCallbacks(autoCollapseRunnable)
            mainHandler.removeCallbacks(autoDismissRunnable)
            if (!isShowing) {
                isTerminalDismissPending = false
                onTerminalDismissed?.invoke()
                onTerminalDismissed = null
                return@post
            }

            val accent = if (success) Color.parseColor("#22C55E") else Color.parseColor("#EF4444")
            val text = if (label.isNotBlank()) label else if (success) "Done" else "Failed"

            cardWaveformView?.setAnimating(false)
            if (isExpanded) {
                setExpanded(false)
            }
            pillIcon?.setImageResource(
                if (success) android.R.drawable.checkbox_on_background
                else android.R.drawable.ic_dialog_alert
            )
            pillIcon?.imageTintList = ColorStateList.valueOf(accent)
            pillPercentText?.text = text
            pillPercentText?.setTextColor(accent)
            pillRingView?.setState(if (success) 100 else lastPercent.coerceAtLeast(0), accent, indeterminate = false)

            mainHandler.postDelayed(autoDismissRunnable, TERMINAL_HOLD_MS)
        }
    }

    fun dismissImmediately() {
        isTerminalDismissPending = false
        mainHandler.post {
            dismissImmediatelyInternal()
        }
    }

    private fun dismissImmediatelyInternal() {
        mainHandler.removeCallbacks(autoCollapseRunnable)
        mainHandler.removeCallbacks(autoDismissRunnable)
        cardWaveformView?.setAnimating(false)
        isTerminalDismissPending = false
        val callback = onTerminalDismissed
        onTerminalDismissed = null
        val view = rootView
        rootView = null
        collapsedPill = null
        expandedCard = null
        layoutParams = null
        cardWaveformView = null
        pillRingView = null
        cardProgressTrack = null
        isShowing = false
        isExpanded = false
        lastPercent = -1
        if (view != null && windowManager != null) {
            try {
                windowManager.removeView(view)
            } catch (e: Exception) {
                lastError = "removeView failed: ${e.message}"
                Log.e(TAG, lastError!!, e)
            }
        }
        callback?.invoke()
    }

    private data class CutoutGeometry(
        val rect: Rect?,
        val topY: Int,
        val pillHeight: Int,
        val centerGapWidth: Int,
        val screenWidth: Int
    )

    private fun readCutoutGeometry(): CutoutGeometry {
        val dm = appContext.resources.displayMetrics
        val screenWidth = dm.widthPixels
        val defaultPillHeight = dp(34)
        val wm = windowManager ?: return CutoutGeometry(null, dp(6), defaultPillHeight, dp(36), screenWidth)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                val bounds = wm.currentWindowMetrics.bounds
                val actualWidth = bounds.width().takeIf { it > 0 } ?: screenWidth
                val cutout = wm.currentWindowMetrics.windowInsets.displayCutout
                val topRect = cutout?.boundingRects?.firstOrNull { it.top <= dp(24) && it.height() > 0 }
                if (topRect != null) {
                    // Wrap cleanly around the camera cutout with breathing room on both sides.
                    val pillH = maxOf(dp(34), topRect.height() + dp(8)).coerceAtMost(dp(44))
                    val centeredY = maxOf(dp(2), topRect.centerY() - (pillH / 2))
                    val centerTolerance = dp(36)
                    val isCentered = Math.abs(topRect.centerX() - (actualWidth / 2)) <= centerTolerance
                    val gapW = if (isCentered) topRect.width() + dp(18) else dp(16)
                    return CutoutGeometry(topRect, centeredY, pillH, gapW, actualWidth)
                }
            } catch (e: Exception) {
                Log.w(TAG, "Cutout metrics lookup failed: ${e.message}")
            }
        }
        return CutoutGeometry(null, dp(6), defaultPillHeight, dp(32), screenWidth)
    }

    private fun attachOverlay() {
        val wm = windowManager ?: return
        if (!canDrawOverlays()) {
            lastError = "SYSTEM_ALERT_WINDOW not granted"
            return
        }
        try {
            val geo = readCutoutGeometry()
            val container = buildViews(geo)
            val windowType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            } else {
                @Suppress("DEPRECATION")
                WindowManager.LayoutParams.TYPE_PHONE
            }

            val params = WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                windowType,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                    WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                    WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH or
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                    WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT
            ).apply {
                gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    layoutInDisplayCutoutMode =
                        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                }
                y = geo.topY
            }

            wm.addView(container, params)
            rootView = container
            layoutParams = params
            isShowing = true
            isExpanded = false
            lastError = null
            Log.i(TAG, "Dynamic Bar attached at y=${params.y}px pillH=${geo.pillHeight}px gap=${geo.centerGapWidth}px cutout=${geo.rect}")
        } catch (e: Exception) {
            lastError = "addView failed: ${e.javaClass.simpleName}: ${e.message}"
            Log.e(TAG, lastError!!, e)
            isShowing = false
            rootView = null
            layoutParams = null
        }
    }

    private fun buildViews(geo: CutoutGeometry): FrameLayout {
        val root = FrameLayout(appContext).apply {
            visibility = View.VISIBLE
            alpha = 1f
            clipChildren = false
            clipToPadding = false
            setOnTouchListener { _, event ->
                if (isExpanded && event.action == MotionEvent.ACTION_OUTSIDE) {
                    setExpanded(false)
                }
                false
            }
        }

        // --- Collapsed Split Camera-Cutout Dynamic Bar Pill ---
        val pillBg = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(999).toFloat()
            setColor(Color.parseColor("#000000"))
            setStroke(dp(1), Color.parseColor("#2EFFFFFF"))
        }
        val pill = LinearLayout(appContext).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = pillBg
            elevation = dp(10).toFloat()
            setPadding(dp(12), 0, dp(10), 0)
            setOnClickListener { setExpanded(true) }
            setOnLongClickListener {
                try {
                    appContext.startActivity(
                        ClipboardCaptureActivity.createIntent(
                            appContext,
                            trigger = "dynamic_island_tap",
                            silent = false,
                            forcePush = true
                        )
                    )
                } catch (e: Exception) {
                    Log.w(TAG, "Dynamic Island clipboard trigger failed: ${e.message}")
                }
                true
            }
        }

        val leftWing = LinearLayout(appContext).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val icon = ImageView(appContext).apply {
            setImageResource(R.drawable.ic_stat_localshare)
            imageTintList = ColorStateList.valueOf(Color.parseColor(COLOR_SEND))
        }
        val pctText = TextView(appContext).apply {
            text = "0%"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            fontFeatureSettings = "tnum"
            setPadding(dp(5), 0, 0, 0)
            maxLines = 1
        }
        leftWing.addView(icon, LinearLayout.LayoutParams(dp(15), dp(15)))
        leftWing.addView(pctText)

        // Exact cutout gap keeping the physical camera lens clear and centered inside the bar
        val cutoutGap = View(appContext)

        val ringSize = dp(20)
        val ringView = CircularProgressRingView(appContext)

        pill.addView(leftWing, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))
        pill.addView(cutoutGap, LinearLayout.LayoutParams(geo.centerGapWidth, 1))
        pill.addView(ringView, LinearLayout.LayoutParams(ringSize, ringSize))

        // --- Expanded Dynamic Bar Card (matching iOS Dynamic Island / Fluid Cloud proportions) ---
        val expandedWidth = (geo.screenWidth * 0.92f).toInt().coerceAtLeast(dp(300))
        val topClearance = geo.rect?.let { maxOf(dp(14), it.bottom - geo.topY + dp(10)) } ?: dp(16)
        val cardBg = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(30).toFloat()
            setColor(Color.parseColor("#000000"))
            setStroke(dp(1), Color.parseColor("#2BFFFFFF"))
        }
        val card = LinearLayout(appContext).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg
            elevation = dp(16).toFloat()
            setPadding(dp(18), topClearance, dp(18), dp(16))
            visibility = View.GONE
            setOnClickListener { setExpanded(false) }
        }

        val headerRow = LinearLayout(appContext).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }

        val badgeDrawable = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(13).toFloat()
            setColor(Color.parseColor("#263B82F6"))
        }
        val badgeFrame = FrameLayout(appContext).apply {
            background = badgeDrawable
        }
        val cardIconView = ImageView(appContext).apply {
            setImageResource(R.drawable.ic_stat_localshare)
            imageTintList = ColorStateList.valueOf(Color.parseColor(COLOR_SEND_END))
        }
        badgeFrame.addView(cardIconView, FrameLayout.LayoutParams(dp(22), dp(22), Gravity.CENTER))

        val titleCol = LinearLayout(appContext).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(12), 0, dp(10), 0)
        }
        val titleTv = TextView(appContext).apply {
            text = "LocalShare Transfer"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.MIDDLE
        }
        val subTv = TextView(appContext).apply {
            text = "Preparing transfer..."
            setTextColor(Color.parseColor("#9CA3AF"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            fontFeatureSettings = "tnum"
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        titleCol.addView(titleTv)
        titleCol.addView(subTv)

        val rightCol = LinearLayout(appContext).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.END
        }
        val waveform = TransferWaveformView(appContext)
        val cardSpdTv = TextView(appContext).apply {
            text = ""
            setTextColor(Color.parseColor(COLOR_SEND_END))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            fontFeatureSettings = "tnum"
            maxLines = 1
        }
        rightCol.addView(waveform, LinearLayout.LayoutParams(dp(26), dp(16)).apply {
            gravity = Gravity.END
            bottomMargin = dp(2)
        })
        rightCol.addView(cardSpdTv)

        headerRow.addView(badgeFrame, LinearLayout.LayoutParams(dp(42), dp(42)))
        headerRow.addView(titleCol, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        headerRow.addView(rightCol)

        val progressBarView = SmoothProgressBarView(appContext)

        val metricsRow = LinearLayout(appContext).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val cardPctTv = TextView(appContext).apply {
            text = "0%"
            setTextColor(Color.parseColor("#E5E7EB"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            fontFeatureSettings = "tnum"
        }
        val cardEtaTv = TextView(appContext).apply {
            text = ""
            setTextColor(Color.parseColor("#9CA3AF"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            fontFeatureSettings = "tnum"
            gravity = Gravity.END
        }
        metricsRow.addView(cardPctTv, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        metricsRow.addView(cardEtaTv, LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT))

        val btnRow = LinearLayout(appContext).apply {
            orientation = LinearLayout.HORIZONTAL
        }
        val openBtn = createActionPill("Open App", "#293B82F6", "#93C5FD") {
            launchApp()
            setExpanded(false)
        }
        val cancelBtn = createActionPill("Cancel", "#29EF4444", "#FCA5A5") {
            onCancelClicked()
            dismissImmediatelyInternal()
        }
        btnRow.addView(openBtn, LinearLayout.LayoutParams(0, dp(36), 1f).apply { marginEnd = dp(10) })
        btnRow.addView(cancelBtn, LinearLayout.LayoutParams(0, dp(36), 1f))

        card.addView(headerRow)
        card.addView(progressBarView, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(7)).apply {
            topMargin = dp(14)
            bottomMargin = dp(6)
        })
        card.addView(metricsRow)
        card.addView(btnRow, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(12)
        })

        root.addView(pill, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, geo.pillHeight).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
        })
        root.addView(card, FrameLayout.LayoutParams(expandedWidth, FrameLayout.LayoutParams.WRAP_CONTENT).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
        })

        collapsedPill = pill
        expandedCard = card
        pillIcon = icon
        pillPercentText = pctText
        pillRingView = ringView
        cardBadgeBg = badgeDrawable
        cardIcon = cardIconView
        cardTitleText = titleTv
        cardSubtitleText = subTv
        cardSpeedText = cardSpdTv
        cardWaveformView = waveform
        cardProgressTrack = progressBarView
        cardPercentText = cardPctTv
        cardEtaText = cardEtaTv

        return root
    }

    private fun createActionPill(label: String, bgHex: String, textHex: String, onClick: () -> Unit): TextView {
        val bg = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(999).toFloat()
            setColor(Color.parseColor(bgHex))
        }
        return TextView(appContext).apply {
            text = label
            gravity = Gravity.CENTER
            background = bg
            setTextColor(Color.parseColor(textHex))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
            setOnClickListener { onClick() }
        }
    }

    private fun setExpanded(expand: Boolean) {
        val root = rootView ?: return
        val pill = collapsedPill ?: return
        val card = expandedCard ?: return
        if (isExpanded == expand) return
        isExpanded = expand
        mainHandler.removeCallbacks(autoCollapseRunnable)

        val transition = TransitionSet().apply {
            ordering = TransitionSet.ORDERING_TOGETHER
            addTransition(ChangeBounds())
            addTransition(Fade())
            duration = if (expand) 260L else 200L
            interpolator = if (expand) OvershootInterpolator(0.75f) else AccelerateDecelerateInterpolator()
        }
        TransitionManager.beginDelayedTransition(root, transition)
        pill.visibility = if (expand) View.GONE else View.VISIBLE
        card.visibility = if (expand) View.VISIBLE else View.GONE

        if (expand) {
            mainHandler.postDelayed(autoCollapseRunnable, AUTO_COLLAPSE_MS)
        }
    }

    private fun launchApp() {
        try {
            val launch = appContext.packageManager
                .getLaunchIntentForPackage(appContext.packageName)
                ?.apply { flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP }
                ?: return
            appContext.startActivity(launch)
        } catch (e: Exception) {
            lastError = "launchApp failed: ${e.message}"
            Log.e(TAG, lastError!!, e)
        }
    }

    private data class ParsedContent(
        val fileName: String,
        val detail: String,
        val speed: String,
        val eta: String
    )

    private fun parseContentFallback(title: String, content: String): ParsedContent {
        val trimmed = content.trim()
        if (trimmed.isEmpty()) {
            return ParsedContent(title.ifBlank { "LocalShare Transfer" }, "", "", "")
        }
        val parts = trimmed.split(" • ").map { it.trim() }.filter { it.isNotEmpty() }
        val head = parts.firstOrNull().orEmpty()
        val fileName = head.substringBefore(" — ").trim()
        val speed = parts.firstOrNull { it.contains("/s", ignoreCase = true) }.orEmpty()
        val eta = parts.firstOrNull { it.contains("left", ignoreCase = true) }.orEmpty()
        val sizePart = parts.firstOrNull { it.contains(" of ", ignoreCase = true) || it.contains(" / ") }.orEmpty()
        val verb = if (title.contains("Receiv", ignoreCase = true)) "Receiving" else "Sending"
        val detail = if (sizePart.isNotEmpty()) "$verb • $sizePart" else verb
        return ParsedContent(fileName, detail, speed, eta)
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            appContext.resources.displayMetrics
        ).toInt()

    /**
     * Crisp custom Canvas circular progress ring displayed on the right wing of the Dynamic Bar.
     */
    private class CircularProgressRingView(context: Context) : View(context) {
        private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = Color.parseColor("#38FFFFFF")
            strokeCap = Paint.Cap.ROUND
        }
        private val arcPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = Color.parseColor(COLOR_SEND)
            strokeCap = Paint.Cap.ROUND
        }
        private val arcRect = RectF()
        private var percent = 0
        private var indeterminate = false

        fun setState(progress: Int, accentColor: Int, indeterminate: Boolean) {
            val next = progress.coerceIn(0, 100)
            this.percent = next
            this.indeterminate = indeterminate
            arcPaint.color = accentColor
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val stroke = width * 0.14f
            trackPaint.strokeWidth = stroke
            arcPaint.strokeWidth = stroke
            val half = stroke / 2f + 1f
            arcRect.set(half, half, width - half, height - half)
            canvas.drawArc(arcRect, 0f, 360f, false, trackPaint)
            val sweep = if (indeterminate) 90f else (percent * 3.6f)
            if (sweep > 0f) {
                canvas.drawArc(arcRect, -90f, sweep, false, arcPaint)
            }
        }
    }

    /**
     * Pixel-accurate gradient rounded progress bar for the expanded Dynamic Bar card.
     */
    private class SmoothProgressBarView(context: Context) : View(context) {
        private val trackPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = Color.parseColor("#2EFFFFFF")
        }
        private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
        }
        private val rect = RectF()
        private var percent = 0
        private var colorStart = Color.parseColor(COLOR_SEND)
        private var colorEnd = Color.parseColor(COLOR_SEND_END)

        fun setProgress(progress: Int, startColor: Int, endColor: Int) {
            percent = progress.coerceIn(0, 100)
            colorStart = startColor
            colorEnd = endColor
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val w = width.toFloat()
            val h = height.toFloat()
            val radius = h / 2f
            rect.set(0f, 0f, w, h)
            canvas.drawRoundRect(rect, radius, radius, trackPaint)
            if (percent > 0) {
                val fillW = maxOf(h, (w * percent) / 100f).coerceAtMost(w)
                fillPaint.shader = LinearGradient(0f, 0f, fillW, 0f, colorStart, colorEnd, Shader.TileMode.CLAMP)
                rect.set(0f, 0f, fillW, h)
                canvas.drawRoundRect(rect, radius, radius, fillPaint)
            }
        }
    }

    /**
     * Subtle animated 4-bar equalizer wave giving the expanded Dynamic Bar life during transfer.
     */
    private class TransferWaveformView(context: Context) : View(context) {
        private val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = Color.parseColor(COLOR_SEND_END)
        }
        private val rect = RectF()
        private var phase = 0f
        private var animator: ValueAnimator? = null

        fun setAccentColor(color: Int) {
            barPaint.color = color
            invalidate()
        }

        fun setAnimating(active: Boolean) {
            if (active) {
                if (animator?.isRunning == true) return
                animator = ValueAnimator.ofFloat(0f, (Math.PI * 2).toFloat()).apply {
                    duration = 1100L
                    repeatCount = ValueAnimator.INFINITE
                    addUpdateListener {
                        phase = it.animatedValue as Float
                        invalidate()
                    }
                    start()
                }
            } else {
                animator?.cancel()
                animator = null
                invalidate()
            }
        }

        override fun onDetachedFromWindow() {
            animator?.cancel()
            animator = null
            super.onDetachedFromWindow()
        }

        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            val barCount = 4
            val gap = width * 0.14f
            val barW = (width - gap * (barCount - 1)) / barCount
            val maxH = height.toFloat()
            val minH = maxH * 0.25f
            for (i in 0 until barCount) {
                val factor = 0.5f + 0.5f * kotlin.math.sin(phase + i * 1.1f)
                val barH = minH + (maxH - minH) * factor
                val left = i * (barW + gap)
                val top = (maxH - barH) / 2f
                rect.set(left, top, left + barW, top + barH)
                canvas.drawRoundRect(rect, barW / 2f, barW / 2f, barPaint)
            }
        }
    }

    companion object {
        private const val TAG = "LocalShareIsland"
        private const val COLOR_SEND = "#3B82F6"
        private const val COLOR_SEND_END = "#60A5FA"
        private const val COLOR_RECEIVE = "#10B981"
        private const val COLOR_RECEIVE_END = "#34D399"
        private const val AUTO_COLLAPSE_MS = 7000L
        private const val TERMINAL_HOLD_MS = 2200L
    }
}
