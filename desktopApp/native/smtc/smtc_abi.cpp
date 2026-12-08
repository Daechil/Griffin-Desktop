// Windows System Media Transport Controls, for MinGW builds.
//
// The same library as smtc_jni.cpp — same exports, same behaviour — written
// against the raw WinRT ABI headers instead of C++/WinRT, which MinGW does not
// ship. Without it a locally built desktop app had no media keys and no card in
// the volume flyout; only the MSVC-built CI artifacts did.
//
// The threading is unchanged: one thread of this library's own owns a hidden
// window, the SMTC object hung off it, and the message loop that delivers both
// button presses and the updates posted from Kotlin.

#include <jni.h>

#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <roapi.h>
#include <winstring.h>
#include <systemmediatransportcontrolsinterop.h>
// MinGW's windows.foundation.h specialises IReference for both BYTE and boolean,
// which are the same unsigned char there, and refuses to compile. Nothing here
// uses either; skipping the BYTE one is enough.
#define ____FIReference_1_BYTE_INTERFACE_DEFINED__
#include <windows.foundation.h>
#include <windows.media.h>
#include <windows.storage.streams.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cwchar>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>

using namespace ABI::Windows::Foundation;
using namespace ABI::Windows::Media;
using namespace ABI::Windows::Storage::Streams;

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
ISystemMediaTransportControls* g_controls = nullptr;
EventRegistrationToken g_button_token{};
bool g_has_button_token = false;
// Held for as long as the library lives: the seek event is registered on it and
// has to be taken back off it before the controls are released.
ISystemMediaTransportControls2* g_controls2 = nullptr;
EventRegistrationToken g_seek_token{};
bool g_has_seek_token = false;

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

class RoInitGuard {
public:
    explicit RoInitGuard(RO_INIT_TYPE type) noexcept : result_(RoInitialize(type)) {}
    ~RoInitGuard() noexcept {
        if (SUCCEEDED(result_)) {
            RoUninitialize();
        }
    }
    RoInitGuard(const RoInitGuard&) = delete;
    RoInitGuard& operator=(const RoInitGuard&) = delete;
    bool ok() const noexcept { return SUCCEEDED(result_) || result_ == RPC_E_CHANGED_MODE; }

private:
    HRESULT result_;
};

template <typename T>
void release(T*& value) {
    if (value != nullptr) {
        value->Release();
        value = nullptr;
    }
}

/** An HSTRING that frees itself. */
class Hstring {
public:
    explicit Hstring(const std::wstring& value) {
        WindowsCreateString(value.c_str(), static_cast<UINT32>(value.size()), &handle_);
    }
    explicit Hstring(const wchar_t* value) {
        WindowsCreateString(value, static_cast<UINT32>(wcslen(value)), &handle_);
    }
    ~Hstring() {
        if (handle_ != nullptr) WindowsDeleteString(handle_);
    }
    Hstring(const Hstring&) = delete;
    Hstring& operator=(const Hstring&) = delete;
    HSTRING get() const { return handle_; }

private:
    HSTRING handle_ = nullptr;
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

using ButtonHandler = ITypedEventHandler<SystemMediaTransportControls*, SystemMediaTransportControlsButtonPressedEventArgs*>;

/** The ButtonPressed delegate. Lives as long as the library; its count only guards misuse. */
class ButtonPressed final : public ButtonHandler {
public:
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** out) override {
        if (out == nullptr) return E_POINTER;
        if (id == __uuidof(IUnknown) || id == __uuidof(IAgileObject) || id == __uuidof(ButtonHandler)) {
            *out = static_cast<ButtonHandler*>(this);
            AddRef();
            return S_OK;
        }
        *out = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++count_; }
    ULONG STDMETHODCALLTYPE Release() override { return --count_; }

    HRESULT STDMETHODCALLTYPE Invoke(
        ISystemMediaTransportControls*, ISystemMediaTransportControlsButtonPressedEventArgs* args) override {
        if (args == nullptr) return S_OK;
        SystemMediaTransportControlsButton button;
        if (FAILED(args->get_Button(&button))) return S_OK;
        switch (button) {
            case SystemMediaTransportControlsButton_Play: notify(BUTTON_PLAY); break;
            case SystemMediaTransportControlsButton_Pause: notify(BUTTON_PAUSE); break;
            case SystemMediaTransportControlsButton_Next: notify(BUTTON_NEXT); break;
            case SystemMediaTransportControlsButton_Previous: notify(BUTTON_PREVIOUS); break;
            case SystemMediaTransportControlsButton_Stop: notify(BUTTON_STOP); break;
            default: break;
        }
        return S_OK;
    }

private:
    std::atomic<ULONG> count_{1};
};

ButtonPressed g_button_handler;

using SeekHandler = ITypedEventHandler<
    SystemMediaTransportControls*, PlaybackPositionChangeRequestedEventArgs*>;

/** The PlaybackPositionChangeRequested delegate — the shell's scrubber being let go. */
class PositionChangeRequested final : public SeekHandler {
public:
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void** out) override {
        if (out == nullptr) return E_POINTER;
        if (id == __uuidof(IUnknown) || id == __uuidof(IAgileObject) || id == __uuidof(SeekHandler)) {
            *out = static_cast<SeekHandler*>(this);
            AddRef();
            return S_OK;
        }
        *out = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++count_; }
    ULONG STDMETHODCALLTYPE Release() override { return --count_; }

    HRESULT STDMETHODCALLTYPE Invoke(
        ISystemMediaTransportControls*,
        IPlaybackPositionChangeRequestedEventArgs* args) override {
        if (args == nullptr) return S_OK;
        TimeSpan position{};
        if (SUCCEEDED(args->get_RequestedPlaybackPosition(&position))) {
            // A WinRT TimeSpan is 100 ns ticks; the player wants milliseconds.
            notify_seek(position.Duration / 10'000);
        }
        return S_OK;
    }

private:
    std::atomic<ULONG> count_{1};
};

PositionChangeRequested g_seek_handler;

/** WinRT TimeSpan is in 100 ns ticks. */
TimeSpan ticks(long long ms) { return TimeSpan{ms * 10'000}; }

void apply_thumbnail(ISystemMediaTransportControlsDisplayUpdater* updater, const std::wstring& art) {
    if (art.empty()) {
        updater->put_Thumbnail(nullptr);
        return;
    }
    // A remote URL is fine: the shell fetches it itself.
    IUriRuntimeClassFactory* uris = nullptr;
    IUriRuntimeClass* uri = nullptr;
    IRandomAccessStreamReferenceStatics* references = nullptr;
    IRandomAccessStreamReference* reference = nullptr;
    const Hstring uri_class(RuntimeClass_Windows_Foundation_Uri);
    const Hstring reference_class(RuntimeClass_Windows_Storage_Streams_RandomAccessStreamReference);
    const Hstring value(art);
    if (SUCCEEDED(RoGetActivationFactory(uri_class.get(), __uuidof(IUriRuntimeClassFactory), reinterpret_cast<void**>(&uris))) &&
        SUCCEEDED(uris->CreateUri(value.get(), &uri)) &&
        SUCCEEDED(RoGetActivationFactory(
            reference_class.get(), __uuidof(IRandomAccessStreamReferenceStatics), reinterpret_cast<void**>(&references))) &&
        SUCCEEDED(references->CreateFromUri(uri, &reference))) {
        updater->put_Thumbnail(reference);
    } else {
        updater->put_Thumbnail(nullptr);
    }
    release(reference);
    release(references);
    release(uri);
    release(uris);
}

void apply_timeline(const Update& update) {
    if (g_controls2 == nullptr) return;
    IInspectable* instance = nullptr;
    ISystemMediaTransportControlsTimelineProperties* timeline = nullptr;
    const Hstring timeline_class(RuntimeClass_Windows_Media_SystemMediaTransportControlsTimelineProperties);
    if (SUCCEEDED(RoActivateInstance(timeline_class.get(), &instance)) &&
        SUCCEEDED(instance->QueryInterface(
            __uuidof(ISystemMediaTransportControlsTimelineProperties), reinterpret_cast<void**>(&timeline)))) {
        const long long duration = std::max(0LL, update.duration_ms);
        const long long position = std::clamp(update.position_ms, 0LL, duration);
        timeline->put_StartTime(ticks(0));
        timeline->put_MinSeekTime(ticks(0));
        timeline->put_Position(ticks(position));
        timeline->put_MaxSeekTime(ticks(duration));
        timeline->put_EndTime(ticks(duration));
        g_controls2->UpdateTimelineProperties(timeline);
    }
    release(timeline);
    release(instance);
}

void apply(const Update& update) {
    if (g_controls == nullptr) return;

    g_controls->put_PlaybackStatus(update.playing ? MediaPlaybackStatus_Playing : MediaPlaybackStatus_Paused);

    const bool metadata_changed = !g_last_metadata.valid ||
        g_last_metadata.title != update.title ||
        g_last_metadata.artist != update.artist ||
        g_last_metadata.album != update.album;
    const bool art_changed = !g_last_metadata.valid || g_last_metadata.art != update.art;

    if (metadata_changed || art_changed) {
        ISystemMediaTransportControlsDisplayUpdater* updater = nullptr;
        if (SUCCEEDED(g_controls->get_DisplayUpdater(&updater)) && updater != nullptr) {
            updater->put_Type(MediaPlaybackType_Music);
            if (metadata_changed) {
                IMusicDisplayProperties* music = nullptr;
                if (SUCCEEDED(updater->get_MusicProperties(&music)) && music != nullptr) {
                    const Hstring title(update.title);
                    const Hstring artist(update.artist);
                    music->put_Title(title.get());
                    music->put_Artist(artist.get());
                    IMusicDisplayProperties2* music2 = nullptr;
                    if (SUCCEEDED(music->QueryInterface(__uuidof(IMusicDisplayProperties2), reinterpret_cast<void**>(&music2)))) {
                        const Hstring album(update.album);
                        music2->put_AlbumTitle(album.get());
                        release(music2);
                    }
                    release(music);
                }
            }
            if (art_changed) {
                apply_thumbnail(updater, update.art);
            }
            updater->Update();
            release(updater);
            g_last_metadata.valid = true;
            g_last_metadata.title = update.title;
            g_last_metadata.artist = update.artist;
            g_last_metadata.album = update.album;
            g_last_metadata.art = update.art;
        }
    }

    apply_timeline(update);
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

bool create_controls(HWND window) {
    ISystemMediaTransportControlsInterop* interop = nullptr;
    const Hstring smtc_class(RuntimeClass_Windows_Media_SystemMediaTransportControls);
    HRESULT status = RoGetActivationFactory(
        smtc_class.get(), __uuidof(ISystemMediaTransportControlsInterop), reinterpret_cast<void**>(&interop));
    if (SUCCEEDED(status)) {
        status = interop->GetForWindow(
            window, __uuidof(ISystemMediaTransportControls), reinterpret_cast<void**>(&g_controls));
    }
    release(interop);
    if (FAILED(status) || g_controls == nullptr) return false;

    g_controls->put_IsEnabled(true);
    g_controls->put_IsPlayEnabled(true);
    g_controls->put_IsPauseEnabled(true);
    g_controls->put_IsNextEnabled(true);
    g_controls->put_IsPreviousEnabled(true);
    g_controls->put_IsStopEnabled(true);
    g_has_button_token = SUCCEEDED(g_controls->add_ButtonPressed(&g_button_handler, &g_button_token));
    // The scrubber the timeline properties enable is what raises this; without it
    // dragging the shell's progress bar would do nothing.
    if (SUCCEEDED(g_controls->QueryInterface(
            __uuidof(ISystemMediaTransportControls2), reinterpret_cast<void**>(&g_controls2))) &&
        g_controls2 != nullptr) {
        g_has_seek_token = SUCCEEDED(g_controls2->add_PlaybackPositionChangeRequested(&g_seek_handler, &g_seek_token));
    }
    return true;
}

void pump() {
    RoInitGuard apartment(RO_INIT_SINGLETHREADED);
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
        ready = (window != nullptr && create_controls(window));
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

    if (g_controls2 != nullptr) {
        if (g_has_seek_token) {
            g_controls2->remove_PlaybackPositionChangeRequested(g_seek_token);
            g_has_seek_token = false;
            g_seek_token = {};
        }
        release(g_controls2);
    }
    if (g_controls != nullptr) {
        if (g_has_button_token) {
            g_controls->remove_ButtonPressed(g_button_token);
            g_has_button_token = false;
            g_button_token = {};
        }
        g_controls->put_IsEnabled(false);
        release(g_controls);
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
