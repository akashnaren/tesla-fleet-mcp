import { describe, expect, it } from "vitest";
import { AppError } from "../src/types.js";
import { selectVehicle, toVehicleSummary } from "../src/vehicle-selector.js";
import { SAMPLE_VEHICLES } from "./helpers.js";

const vehicles = SAMPLE_VEHICLES.response.map((item) => toVehicleSummary(item));

describe("vehicle selector", () => {
  it("selects by VIN case-insensitively", () => {
    expect(selectVehicle(vehicles, "7saygdee5pa042427", undefined).display_name).toBe("2023 Model Y");
  });

  it("selects by exact display name", () => {
    expect(selectVehicle(vehicles, "2024 model y", undefined).vin).toBe("7SAYGDEE1RF152509");
  });

  it("selects by case-insensitive substring", () => {
    expect(selectVehicle(vehicles, "2023 Model Y", undefined).vin).toBe("7SAYGDEE5PA042427");
    expect(selectVehicle(vehicles, "2023", undefined).vin).toBe("7SAYGDEE5PA042427");
  });

  it("uses TESLA_DEFAULT_VEHICLE when selector is omitted", () => {
    expect(selectVehicle(vehicles, undefined, "2024 Model Y").vin).toBe("7SAYGDEE1RF152509");
  });

  it("fails clearly when a substring is ambiguous", () => {
    const twins = [
      toVehicleSummary({ ...SAMPLE_VEHICLES.response[0], display_name: "Model Y Left" }),
      toVehicleSummary({ ...SAMPLE_VEHICLES.response[1], display_name: "Model Y Right" }),
    ];
    expect(() => selectVehicle(twins, "Model Y", undefined)).toThrow(AppError);
    try {
      selectVehicle(twins, "Model Y", undefined);
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("vehicle_ambiguous");
    }
  });

  it("fails when no vehicle matches", () => {
    expect(() => selectVehicle(vehicles, "Cybertruck", undefined)).toThrow(/No vehicle matched/);
  });
});
