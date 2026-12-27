# Computer Use

This optional plugin registers the `computer_use` tool and a profile resource named
`aghdesktop`. The package contains the tool and its web presentation. It carries
no device credentials or executable desktop helper.

Installation alone never starts a helper or authorizes an application.
The local macOS development build requires a matching verified helper,
a trusted bundled plugin and an attended local-dev session. Start with
`{"method":"listApps","params":{}}` to choose an application on the Mac. Window titles and control
labels from that application may be sent to the configured model. Use only
non-sensitive test windows. A write requires one-time review. Use Esc or the
menu bar stop control to disconnect. Other builds require their own Host
integration and grants.
