from datetime import timedelta

from homeassistant.components.sensor import SensorEntity
from homeassistant.util import dt as dt_util

from . import SENSOREN, stand

SCAN_INTERVAL = timedelta(seconds=30)


async def async_setup_platform(hass, config, async_add_entities, discovery_info=None):
    async_add_entities([Teller(i, k, v[0]) for i, (k, v) in enumerate(SENSOREN.items())] + [Lading()], True)


class Teller(SensorEntity):
    _attr_device_class = "energy"
    _attr_state_class = "total_increasing"
    _attr_native_unit_of_measurement = "kWh"
    _attr_suggested_display_precision = 1

    def __init__(self, i, sleutel, naam):
        self._i, self._attr_name, self._attr_unique_id = i, naam, sleutel
        self.entity_id = f"sensor.{sleutel}"

    def update(self):
        self._attr_native_value = round(stand(dt_util.utcnow().timestamp())[self._i], 4)


class Lading(SensorEntity):
    _attr_device_class = "battery"
    _attr_state_class = "measurement"
    _attr_native_unit_of_measurement = "%"
    _attr_name, _attr_unique_id, entity_id = "Thuisbatterij Lading", "thuisbatterij_lading", "sensor.thuisbatterij_lading"

    def update(self):
        self._attr_native_value = round(stand(dt_util.utcnow().timestamp())[6])
