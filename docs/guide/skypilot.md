# Set up SkyPilot on Mac

English | [简体中文](skypilot.zh-CN.md)

SkyPilot is a desktop companion for real-time voice and screen sharing. If you only need dictation or read-aloud in a conversation, see [Voice](voice.md).

## Before you start

Use the [Agnes Harness desktop app](install.md#desktop) on an Apple silicon Mac running macOS 14 or later. Select the local workbench and enable the approved SkyPilot plugin in **Plugins → Installed**. The plugin switch alone does not start the companion.

## Configure and test

1. Select **SkyPilot** in the sidebar. On first use, **Configure** opens the model settings. You can also open **Settings → Models & accounts → Specialized models → SkyPilot**.
2. Choose a live voice provider, enter its connection settings and select a model and voice. Depending on the plugin version, the choices include Qwen, Gemini Live, Volcengine SeedRealtime and OpenAI Realtime. Older versions may only show Qwen. Check the notes beside your provider for screen sampling and text input limits.
3. Under the execution model, reuse an eligible AGH model or enter a separate connection manually. Check the selected model and endpoint before entering a key.
4. Save before choosing **Test voice connection** or **Test execution connection**. Tests use the saved configuration and do not capture the screen. A successful connection test does not confirm microphone or screen access.
5. Choose **Start**. Grant only the macOS permissions needed for the features you use. Before sharing, hide sensitive windows and confirm which provider will receive the content. Use **Focus** to return to a running companion or **Stop** to end it. Restart the companion to apply saved model changes.

## If the form is missing

- **Only a macOS requirement appears.** Check the chip, OS version and whether you opened the local desktop app. A browser tab on the same Mac cannot launch the companion.
- **No sidebar entry.** Switch from cloud to local and check that the plugin is installed, enabled and active. Retry the status check if offered.
- **The provider selector is missing.** Check the plugin version. SkyPilot has its own reviewed releases. Updating the [desktop app](install.md#data-format-and-upgrade) and updating the [plugin](packages.md) are separate operations.
