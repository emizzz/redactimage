from sysreptor.plugins import PluginConfig


class RedactImagePluginConfig(PluginConfig):
    """
    RedactImage Plugin.

    Adds an image redaction tool to image previews in the markdown editor.
    Draw rectangles over sensitive areas to pixelate them, then save the
    redacted image directly back to the report — without leaving SysReptor.
    """

    # Generated via: python3 -m uuid
    plugin_id = '4eb51e13-1540-4d97-b04f-e298db2d0ebb'

    def ready(self) -> None:
        pass

    def get_frontend_settings(self, request):
        return {}