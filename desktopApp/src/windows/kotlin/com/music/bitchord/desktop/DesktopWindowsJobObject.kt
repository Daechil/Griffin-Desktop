package com.music.bitchord.desktop

import com.sun.jna.Native
import com.sun.jna.Pointer
import com.sun.jna.Structure
import com.sun.jna.platform.win32.BaseTSD
import com.sun.jna.platform.win32.Kernel32
import com.sun.jna.platform.win32.WinNT
import com.sun.jna.win32.StdCallLibrary
import com.sun.jna.win32.W32APIOptions

/**
 * Binds child headless browser processes to a Windows Job Object with
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so even a hard crash or force-quit of the JVM reaps any
 * spawned Chromium worker tree without leaving zombie processes behind.
 */
internal object DesktopWindowsJobObject {

    private const val JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9
    private const val JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000

    private interface Kernel32JobApi : StdCallLibrary {
        fun CreateJobObjectW(lpJobAttributes: Pointer?, lpName: CharArray?): WinNT.HANDLE?
        fun SetInformationJobObject(
            hJob: WinNT.HANDLE,
            jobObjectInformationClass: Int,
            lpJobObjectInformation: Pointer,
            cbJobObjectInformationLength: Int,
        ): Boolean

        fun AssignProcessToJobObject(hJob: WinNT.HANDLE, hProcess: WinNT.HANDLE): Boolean

        companion object {
            val INSTANCE: Kernel32JobApi = Native.load(
                "kernel32",
                Kernel32JobApi::class.java,
                W32APIOptions.DEFAULT_OPTIONS,
            )
        }
    }

    @Structure.FieldOrder(
        "PerProcessUserTimeLimit",
        "PerJobUserTimeLimit",
        "LimitFlags",
        "MinimumWorkingSetSize",
        "MaximumWorkingSetSize",
        "ActiveProcessLimit",
        "Affinity",
        "PriorityClass",
        "SchedulingClass",
    )
    open class JobObjectBasicLimitInformation : Structure() {
        @JvmField var PerProcessUserTimeLimit: Long = 0L
        @JvmField var PerJobUserTimeLimit: Long = 0L
        @JvmField var LimitFlags: Int = 0
        @JvmField var MinimumWorkingSetSize: BaseTSD.SIZE_T = BaseTSD.SIZE_T(0)
        @JvmField var MaximumWorkingSetSize: BaseTSD.SIZE_T = BaseTSD.SIZE_T(0)
        @JvmField var ActiveProcessLimit: Int = 0
        @JvmField var Affinity: BaseTSD.ULONG_PTR = BaseTSD.ULONG_PTR(0)
        @JvmField var PriorityClass: Int = 0
        @JvmField var SchedulingClass: Int = 0
    }

    @Structure.FieldOrder(
        "ReadOperationCount",
        "WriteOperationCount",
        "OtherOperationCount",
        "ReadTransferCount",
        "WriteTransferCount",
        "OtherTransferCount",
    )
    open class IoCounters : Structure() {
        @JvmField var ReadOperationCount: Long = 0L
        @JvmField var WriteOperationCount: Long = 0L
        @JvmField var OtherOperationCount: Long = 0L
        @JvmField var ReadTransferCount: Long = 0L
        @JvmField var WriteTransferCount: Long = 0L
        @JvmField var OtherTransferCount: Long = 0L
    }

    @Structure.FieldOrder(
        "BasicLimitInformation",
        "IoInfo",
        "ProcessMemoryLimit",
        "JobMemoryLimit",
        "PeakProcessMemoryUsed",
        "PeakJobMemoryUsed",
    )
    open class JobObjectExtendedLimitInformation : Structure() {
        @JvmField var BasicLimitInformation: JobObjectBasicLimitInformation = JobObjectBasicLimitInformation()
        @JvmField var IoInfo: IoCounters = IoCounters()
        @JvmField var ProcessMemoryLimit: BaseTSD.SIZE_T = BaseTSD.SIZE_T(0)
        @JvmField var JobMemoryLimit: BaseTSD.SIZE_T = BaseTSD.SIZE_T(0)
        @JvmField var PeakProcessMemoryUsed: BaseTSD.SIZE_T = BaseTSD.SIZE_T(0)
        @JvmField var PeakJobMemoryUsed: BaseTSD.SIZE_T = BaseTSD.SIZE_T(0)
    }

    private val jobHandle: WinNT.HANDLE? by lazy {
        if (!DesktopPlatform.isWindows) return@lazy null
        runCatching {
            val api = Kernel32JobApi.INSTANCE
            val handle = api.CreateJobObjectW(null, null) ?: return@runCatching null
            val info = JobObjectExtendedLimitInformation().apply {
                BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                write()
            }
            if (!api.SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    info.pointer,
                    info.size(),
                )
            ) {
                Kernel32.INSTANCE.CloseHandle(handle)
                null
            } else {
                handle
            }
        }.getOrNull()
    }

    /** Assigns [process] to the app's auto-reaping Windows Job Object. Best-effort. */
    fun assign(process: Process): Boolean {
        val job = jobHandle ?: return false
        return runCatching {
            val pid = process.pid().toInt()
            val procHandle = Kernel32.INSTANCE.OpenProcess(
                WinNT.PROCESS_SET_QUOTA or WinNT.PROCESS_TERMINATE,
                false,
                pid,
            ) ?: return@runCatching false
            try {
                Kernel32JobApi.INSTANCE.AssignProcessToJobObject(job, procHandle)
            } finally {
                Kernel32.INSTANCE.CloseHandle(procHandle)
            }
        }.getOrDefault(false)
    }
}
