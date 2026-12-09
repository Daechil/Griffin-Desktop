package com.music.bitchord.desktop

import com.music.bitchord.desktop.tray.DBusMenu
import com.music.bitchord.desktop.tray.DBusMenuEvent
import com.music.bitchord.desktop.tray.DBusMenuItem
import com.music.bitchord.desktop.tray.DBusMenuLayout
import com.music.bitchord.desktop.tray.DBusMenuProperties
import com.music.bitchord.desktop.tray.DBusMenuShowGroup
import org.freedesktop.dbus.interfaces.Properties
import org.freedesktop.dbus.types.UInt32
import org.freedesktop.dbus.types.Variant

/** D-Bus Menu adapter for [DesktopTrayMenu] (Linux only). */
internal object DesktopTrayMenuDbus {

    fun exported(): Exported = Exported()

    private fun DesktopTrayMenu.Entry.toDbusProperties(): Map<String, Variant<*>> = buildMap {
        if (separator) {
            put("type", Variant("separator"))
            return@buildMap
        }
        put("label", Variant(label.replace("_", "__")))
        put("enabled", Variant(enabled))
        put("visible", Variant(true))
        icon?.let { put("icon-name", Variant(it)) }
    }

    internal class Exported : DBusMenu, Properties {

        override fun getObjectPath(): String = DesktopTrayMenu.OBJECT_PATH

        override fun GetLayout(
            parentId: Int,
            recursionDepth: Int,
            propertyNames: Array<String>,
        ): DBusMenuLayout<UInt32, DBusMenuItem> {
            val wanted = propertyNames.toSet()
            val item = if (parentId == DesktopTrayMenu.ROOT) {
                val children = if (recursionDepth == 0) {
                    emptyList()
                } else {
                    DesktopTrayMenu.entries().map { Variant(it.node(wanted), "(ia{sv}av)") }
                }
                DBusMenuItem(DesktopTrayMenu.ROOT, mapOf("children-display" to Variant("submenu")), children)
            } else {
                DesktopTrayMenu.entries().firstOrNull { it.id == parentId }?.node(wanted)
                    ?: DBusMenuItem(parentId, emptyMap(), emptyList())
            }
            return DBusMenuLayout(UInt32(DesktopTrayMenu.revision().toLong()), item)
        }

        override fun GetGroupProperties(ids: IntArray, propertyNames: Array<String>): List<DBusMenuProperties> {
            val wanted = propertyNames.toSet()
            val requested = ids.toSet()
            return DesktopTrayMenu.entries()
                .filter { requested.isEmpty() || it.id in requested }
                .map { DBusMenuProperties(it.id, it.toDbusProperties().retaining(wanted)) }
        }

        override fun GetProperty(id: Int, name: String): Variant<*> =
            DesktopTrayMenu.entries().firstOrNull { it.id == id }?.toDbusProperties()?.get(name) ?: Variant("")

        override fun Event(id: Int, eventId: String, data: Variant<*>?, timestamp: UInt32?) {
            if (eventId == "clicked") DesktopTrayMenu.activate(id)
        }

        override fun EventGroup(events: List<DBusMenuEvent>): List<Int> {
            events.forEach { event -> if (event.eventId == "clicked") DesktopTrayMenu.activate(event.id) }
            return emptyList()
        }

        override fun AboutToShow(id: Int): Boolean = true

        override fun AboutToShowGroup(ids: IntArray): DBusMenuShowGroup<IntArray, IntArray> =
            DBusMenuShowGroup(ids, IntArray(0))

        @Suppress("UNCHECKED_CAST")
        override fun <A : Any?> Get(interfaceName: String, property: String): A =
            menuProperties()[property] as A

        override fun GetAll(interfaceName: String): Map<String, Variant<*>> = menuProperties()

        override fun <A : Any?> Set(interfaceName: String, property: String, value: A) = Unit

        private fun menuProperties(): Map<String, Variant<*>> = mapOf(
            "Version" to Variant(UInt32(3)),
            "Status" to Variant("normal"),
            "TextDirection" to Variant("ltr"),
            "IconThemePath" to Variant(emptyList<String>(), "as"),
        )

        private fun DesktopTrayMenu.Entry.node(wanted: Set<String>): DBusMenuItem =
            DBusMenuItem(id, toDbusProperties().retaining(wanted), emptyList())

        private fun Map<String, Variant<*>>.retaining(wanted: Set<String>): Map<String, Variant<*>> =
            if (wanted.isEmpty()) this else filterKeys { it in wanted }
    }
}
