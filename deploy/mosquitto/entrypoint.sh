#!/bin/sh
set -eu
: "${MQTT_PUBLISHER_PASSWORD:?Set MQTT_PUBLISHER_PASSWORD at deploy time}"
: "${MQTT_SUBSCRIBER_PASSWORD:?Set MQTT_SUBSCRIBER_PASSWORD at deploy time}"
mosquitto_passwd -b -c /mosquitto/data/passwd fleet-telemetry "$MQTT_PUBLISHER_PASSWORD"
mosquitto_passwd -b /mosquitto/data/passwd mcp-receiver "$MQTT_SUBSCRIBER_PASSWORD"
exec mosquitto -c /mosquitto/config/mosquitto.conf
