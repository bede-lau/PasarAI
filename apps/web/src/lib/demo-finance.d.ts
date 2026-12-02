declare module "@pasarai/finance" {
  export function calculatePriceSimulation(input: {
    quantity: string;
    proposedUnitPriceRm: string;
    unitCogsRm: string;
    comparisonGrossProfitRm?: string;
  }): import("@pasarai/contracts/v1").PriceSimulationResponse;
}
