/** The virtual COM11 feed exists only in scripted serial task evaluations. */
export const SERIAL_PORT_FIXTURE_ENV = {
  EMBEDDED_MCP_EVAL_MODE: '1',
  EMBEDDED_MCP_EVAL_PORTS: JSON.stringify([
    {
      path: 'COM11',
      vendorId: '2341',
      productId: '0043',
      description: 'Arduino Uno serial fixture',
      serialNumber: 'EVAL-COM11',
    },
  ]),
} as const;
