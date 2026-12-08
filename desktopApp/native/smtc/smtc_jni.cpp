// Windows System Media Transport Controls, for the desktop player.
//
// SMTC is what puts a track in the volume flyout, on the lock screen and under
// the media keys. It is WinRT, which the JVM cannot reach, so this is the same
// arrangement the Automix analyser already uses: a small library beside the
// application, spoken to over JNI.
//
// Everything happens on one thread of this library's own. SMTC is acquired from
// a window handle, and a window needs a message loop to deliver anything — so
// the thread creates a hidden top-level window, pumps it, and lives as long as
// the player does. The window is never shown; it exists only to be the handle
// SMTC is asked for.

#include <jni.h>

// Both before <windows.h>: its `min`/`max` macros break the standard headers
// C++/WinRT includes, which is the usual way this file would fail to compile.
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <systemmediatransportcontrolsinterop.h>

#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Media.h>
#include <winrt/Windows.Storage.Streams.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>

using namespace winrt;
using namespace winrt::Windows::Media;
using namespace winrt::Windows::Foundation;
using namespace winrt::Windows::Storage::Streams;

namespace {

std::atomic<JavaVM*> g_vm{nullptr};
std::mutex g_lifecycle_mutex;
std::thread g_thread;
std::atomic<bool> g_running{false};

std::mutex g_state_mutex;
std::condition_variable g_start_cv;
bool g_init_done = false;
bool g_stop_requested = false;
HWND g_window = nullptr;

// Owned exclusively by the pump thread while its STA apartment is alive.
SystemMediaTransportControls g_controls{nullptr};
winrt::event_token g_button_token{};
winrt::event_token g_seek_token{};

// Posted to the pump thread rather than acted on from the caller's: every
// WinRT object here belongs to the apartment that created it.
constexpr UINT WM_BITCHORD_UPDATE = WM_APP + 1;
constexpr UINT WM_BITCHORD_QUIT = WM_APP + 2;

struct Update {
    std::wstring title;
    std::wstring artist;
    std::wstring album;
    std::wstring art;
    bool playing;
    long long position_ms;
    long long duration_ms;
};

// Coalesced latest update protected by g_state_mutex; avoids heap leaks and stale HWND posts.
std::optional<Update> g_pending_update;
bool g_update_posted = false;

struct LastMetadata {
    bool valid = false;
    std::wstring title;
    std::wstring artist;
    std::wstring album;
    std::wstring art;
};

LastMetadata g_last_metadata;

class ApartmentGuard {
public:
    explicit ApartmentGuard(apartment_type type) noexcept {
        try {
            init_apartment(type);
            initialized_ = true;
        } catch (...) {
            initialized_ = false;
        }
    }
    ~ApartmentGuard() noexcept {
        if (initialized_) {
            uninit_apartment();
        }
    }
    ApartmentGuard(const ApartmentGuard&) = delete;
    ApartmentGuard& operator=(const ApartmentGuard&) = delete;
    bool ok() const noexcept { return initialized_; }

private:
    bool initialized_ = false;
};

std::wstring widen(JNIEnv* env, jstring value) {
    if (value == nullptr) return {};
    const jchar* chars = env->GetStringChars(value, nullptr);
    if (chars == nullptr) return {};
    const jsize length = env->GetStringLength(value);
    std::wstring out(reinterpret_cast<const wchar_t*>(chars), static_cast<size_t>(length));
    env->ReleaseStringChars(value, chars);
    return out;
}

// The button ids Kotlin knows; see DesktopWindowsMedia.
constexpr jint BUTTON_PLAY = 0;
constexpr jint BUTTON_PAUSE = 1;
constexpr jint BUTTON_NEXT = 2;
constexpr jint BUTTON_PREVIOUS = 3;
constexpr jint BUTTON_STOP = 4;

void notify(jint button) {
    JavaVM* vm = g_vm.load();
    if (vm == nullptr) return;
    JNIEnv* env = nullptr;
    bool attached = false;
    if (vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) != JNI_OK) {
        if (vm->AttachCurrentThreadAsDaemon(reinterpret_cast<void**>(&env), nullptr) != JNI_OK) return;
        attached = true;
    }
    jclass type = env->FindClass("com/music/bitchord/desktop/DesktopWindowsMedia");
    if (type != nullptr) {
        jmethodID method = env->GetStaticMethodID(type, "onButton", "(I)V");
        if (method != nullptr) env->CallStaticVoidMethod(type, method, button);
        env->DeleteLocalRef(type);
    }
    if (env->ExceptionCheck()) env->ExceptionClear();
    if (attached) vm->DetachCurrentThread();
}

/** Tells the player the shell's scrubber was dragged to [position_ms]. */
void notify_seek(long long position_ms) {
    JavaVM* vm = g_vm.load();
    if (vm == nullptr) return;
    JNIEnv* env = nullptr;
    bool attached = false;
    if (vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) != JNI_OK) {
        if (vm->AttachCurrentThreadAsDaemon(reinterpret_cast<void**>(&env), nullptr) != JNI_OK) return;
        attached = true;
    }
    jclass type = env->FindClass("com/music/bitchord/desktop/DesktopWindowsMedia");
    if (type != nullptr) {
        jmethodID method = env->GetStaticMethodID(type, "onSeek", "(J)V");
        if (method != nullptr) env->CallStaticVoidMethod(type, method, static_cast<jlong>(position_ms));
        env->DeleteLocalRef(type);
    }
    if (env->ExceptionCheck()) env->ExceptionClear();
    if (attached) vm->DetachCurrentThread();
}

void apply(const Update& update) {
    if (g_controls == nullptr) return;

    try {
        g_controls.PlaybackStatus(
            update.playing ? MediaPlaybackStatus::Playing : MediaPlaybackStatus::Paused);

        const bool metadata_changed = !g_last_metadata.valid ||
            g_last_metadata.title != update.title ||
            g_last_metadata.artist != update.artist ||
            g_last_metadata.album != update.album;
        const bool art_changed = !g_last_metadata.valid || g_last_metadata.art != update.art;

        if (metadata_changed || art_changed) {
            auto updater = g_controls.DisplayUpdater();
            updater.Type(MediaPlaybackType::Music);
            if (metadata_changed) {
                auto music = updater.MusicProperties();
                music.Title(update.title);
                music.Artist(update.artist);
                music.AlbumTitle(update.album);
            }
            if (art_changed) {
                if (!update.art.empty()) {
                    // A remote URL is fine: the shell fetches it itself.
                    try {
                        updater.Thumbnail(RandomAccessStreamReference::CreateFromUri(Uri(update.art)));
                    } catch (...) {
                        updater.Thumbnail(nullptr);
                    }
                } else {
                    updater.Thumbnail(nullptr);
                }
            }
            updater.Update();
            g_last_metadata.valid = true;
            g_last_metadata.title = update.title;
            g_last_metadata.artist = update.artist;
            g_last_metadata.album = update.album;
            g_last_metadata.art = update.art;
        }

        const long long duration = std::max(0LL, update.duration_ms);
        const long long position = std::clamp(update.position_ms, 0LL, duration);
        SystemMediaTransportControlsTimelineProperties timeline;
        timeline.StartTime(TimeSpan{0});
        timeline.MinSeekTime(TimeSpan{0});
        timeline.Position(std::chrono::milliseconds{position});
        timeline.MaxSeekTime(std::chrono::milliseconds{duration});
        timeline.EndTime(std::chrono::milliseconds{duration});
        g_controls.UpdateTimelineProperties(timeline);
    } catch (...) {
    }
}

LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    if (message == WM_BITCHORD_UPDATE) {
        std::optional<Update> update;
        {
            std::lock_guard<std::mutex> guard(g_state_mutex);
            update = std::move(g_pending_update);
            g_pending_update.reset();
            g_update_posted = false;
        }
        if (update.has_value()) {
            apply(*update);
        }
        return 0;
    }
    if (message == WM_BITCHORD_QUIT) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(window, message, wparam, lparam);
}

void pump() {
    ApartmentGuard apartment(apartment_type::single_threaded);
    HWND window = nullptr;
    bool ready = false;

    if (apartment.ok()) {
        WNDCLASSEXW description{};
        description.cbSize = sizeof(description);
        description.lpfnWndProc = WindowProc;
        description.hInstance = GetModuleHandleW(nullptr);
        description.lpszClassName = L"BitChordSmtcWindow";
        RegisterClassExW(&description);

        // Never shown. SMTC only needs a handle to hang itself off, and a visible
        // window here would be a second BitChord in the taskbar.
        window = CreateWindowExW(
            0, L"BitChordSmtcWindow", L"BitChord", WS_OVERLAPPED,
            0, 0, 0, 0, nullptr, nullptr, description.hInstance, nullptr);
        if (window != nullptr) {
            try {
                auto interop = get_activation_factory<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>();
                check_hresult(interop->GetForWindow(
                    window, guid_of<SystemMediaTransportControls>(), put_abi(g_controls)));
                if (g_controls != nullptr) {
                    g_controls.IsEnabled(true);
                    g_controls.IsPlayEnabled(true);
                    g_controls.IsPauseEnabled(true);
                    g_controls.IsNextEnabled(true);
                    g_controls.IsPreviousEnabled(true);
                    g_controls.IsStopEnabled(true);
                    g_button_token = g_controls.ButtonPressed(
                        [](auto&&, const SystemMediaTransportControlsButtonPressedEventArgs& args) {
                            switch (args.Button()) {
                                case SystemMediaTransportControlsButton::Play: notify(BUTTON_PLAY); break;
                                case SystemMediaTransportControlsButton::Pause: notify(BUTTON_PAUSE); break;
                                case SystemMediaTransportControlsButton::Next: notify(BUTTON_NEXT); break;
                                case SystemMediaTransportControlsButton::Previous: notify(BUTTON_PREVIOUS); break;
                                case SystemMediaTransportControlsButton::Stop: notify(BUTTON_STOP); break;
                                default: break;
                            }
                        });
                    // The scrubber the timeline properties enable is what raises this; without it
                    // dragging the shell's progress bar would do nothing.
                    g_seek_token = g_controls.PlaybackPositionChangeRequested(
                        [](auto&&, const PlaybackPositionChangeRequestedEventArgs& args) {
                            notify_seek(std::chrono::duration_cast<std::chrono::milliseconds>(
                                args.RequestedPlaybackPosition()).count());
                        });
                    ready = true;
                }
            } catch (...) {
                ready = false;
            }
        }
    }

    bool should_pump = false;
    {
        std::lock_guard<std::mutex> guard(g_state_mutex);
        if (ready && !g_stop_requested) {
            g_window = window;
            g_running.store(true);
            should_pump = true;
        } else {
            g_running.store(false);
        }
        g_init_done = true;
    }
    g_start_cv.notify_all();

    if (should_pump) {
        MSG message{};
        while (GetMessageW(&message, nullptr, 0, 0) > 0) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }

    {
        std::lock_guard<std::mutex> guard(g_state_mutex);
        g_running.store(false);
        g_window = nullptr;
        g_pending_update.reset();
        g_update_posted = false;
    }

    if (g_controls != nullptr) {
        try {
            if (g_seek_token.value != 0) {
                g_controls.PlaybackPositionChangeRequested(g_seek_token);
                g_seek_token = {};
            }
            if (g_button_token.value != 0) {
                g_controls.ButtonPressed(g_button_token);
                g_button_token = {};
            }
            g_controls.IsEnabled(false);
        } catch (...) {
        }
        g_controls = nullptr;
    }
    g_last_metadata = {};
    if (window != nullptr) {
        DestroyWindow(window);
        window = nullptr;
    }
}

void stop_pump_locked() {
    {
        std::lock_guard<std::mutex> guard(g_state_mutex);
        g_stop_requested = true;
        g_running.store(false);
        g_pending_update.reset();
        g_update_posted = false;
        if (g_window != nullptr) {
            PostMessageW(g_window, WM_BITCHORD_QUIT, 0, 0);
        }
    }
    if (g_thread.joinable()) {
        g_thread.join();
    }
}

}  // namespace

extern "C" {

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
    g_vm.store(vm);
    return JNI_VERSION_1_6;
}

JNIEXPORT void JNICALL JNI_OnUnload(JavaVM*, void*) {
    {
        std::lock_guard<std::mutex> lifecycle(g_lifecycle_mutex);
        stop_pump_locked();
    }
    g_vm.store(nullptr);
}

JNIEXPORT jboolean JNICALL
Java_com_music_bitchord_desktop_DesktopWindowsMedia_nativeStart(JNIEnv*, jobject) {
    std::lock_guard<std::mutex> lifecycle(g_lifecycle_mutex);
    if (g_thread.joinable()) {
        if (g_running.load()) return JNI_TRUE;
        stop_pump_locked();
    }
    {
        std::lock_guard<std::mutex> guard(g_state_mutex);
        g_stop_requested = false;
        g_init_done = false;
        g_pending_update.reset();
        g_update_posted = false;
        g_window = nullptr;
    }
    g_running.store(false);
    g_thread = std::thread(pump);
    {
        std::unique_lock<std::mutex> guard(g_state_mutex);
        g_start_cv.wait_for(guard, std::chrono::milliseconds(2000), [] { return g_init_done; });
    }
    if (!g_running.load()) {
        stop_pump_locked();
        return JNI_FALSE;
    }
    return JNI_TRUE;
}

JNIEXPORT void JNICALL
Java_com_music_bitchord_desktop_DesktopWindowsMedia_nativeUpdate(
    JNIEnv* env, jobject, jstring title, jstring artist, jstring album, jstring art,
    jboolean playing, jlong position_ms, jlong duration_ms) {
    if (!g_running.load()) return;
    Update update{
        widen(env, title), widen(env, artist), widen(env, album), widen(env, art),
        playing == JNI_TRUE, static_cast<long long>(position_ms), static_cast<long long>(duration_ms),
    };
    std::lock_guard<std::mutex> guard(g_state_mutex);
    if (!g_running.load() || g_window == nullptr) return;
    g_pending_update = std::move(update);
    if (!g_update_posted) {
        if (PostMessageW(g_window, WM_BITCHORD_UPDATE, 0, 0) != 0) {
            g_update_posted = true;
        } else {
            g_pending_update.reset();
        }
    }
}

JNIEXPORT void JNICALL
Java_com_music_bitchord_desktop_DesktopWindowsMedia_nativeStop(JNIEnv*, jobject) {
    std::lock_guard<std::mutex> lifecycle(g_lifecycle_mutex);
    stop_pump_locked();
}

}  // extern "C"
