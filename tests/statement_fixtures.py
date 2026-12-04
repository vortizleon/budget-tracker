"""Synthetic BAC-style statement text/PDF for tests (fake names and numbers)."""

SECTION = """TARJETA DE CREDITO
Banco:
BAC San José, S.A. Cédula Jurídica 3-101012009
Marca de tarjeta: AMERICAN EXPRESS
Número de cuenta: ************{acct}
Dueño de la cuenta:
JANE DOE
Fecha de corte: 18-SET-26
Fecha límite pago mínimo: 3-OCT-26
Fecha límite pago de contado: 3-OCT-26
Límite de crédito: USD 5,000.00
Saldo disponible: USD 4,000.00
Plan de lealtad: TEST PLAN
Pago mínimo amortización 800.00 5.00 Saldo anterior 10,000.00 50.00
Pago interés del periodo 200.00 1.00 Saldo del principal adeudado (compras) 3,300.00 40.00
Total pago mínimo 1,000.00 6.00 Total pago de contado 3,300.00 40.00
Saldo al corte {closing_crc} 41.00
Mes y año del estado de cuenta: SET-2026
Movimientos de la tarjeta de crédito
Total de pagos recibidos 500.00- 10.00- 0.00 0.00
B) Detalle de compras del periodo
************{card} JANE /DOE
081999300901 18-AGO-26 SUPERMERCADO UNO SAN JOSE CRC 1,000.00
082599300901 21-AGO-26 TIENDA DOS SAN JOSE CRC 2,500.00
082599300902 22-AGO-26 DEVOLUCION TIENDA DOS CRC 200.00-
082599300903 22-AGO-26 STREAMING SERVICE USD 40.00
Total de compras del periodo (del 19-AGO-26 al 18-SET-26) {purchases_crc} 40.00
C) Detalle de intereses
Monto por intereses corrientes 0.00 0.00
Monto por intereses corrientes del periodo actual 200.00 1.00
Reversión de intereses corrientes del periodo anterior 50.00- 0.00
Total por concepto de intereses 150.00 1.00
Total por concepto de productos y servicios de elección voluntaria 120.00 0.00
Tasa Nominal Anual 35.8800000% 29.6400000%
Puntos: TEST PLAN
Asignados: 1,234.50
Otras líneas de financiamiento (Línea # 1)
Monto de crédito 300.00 Plazo del crédito en meses 6
Moneda USD Tasa nominal anual 0.00
Origen del crédito (establecimiento) SHOP ONE 123 Tasa de interés total anualizada 0.00
Fecha del inicio del crédito 25-JUN-26 Tasa de interés moratoria anual 0.00
Fecha finalización del crédito 25-DIC-26 Tasa anual máxima de interés (TAMI) 30.39
Monto de la cuota otra línea de financiamiento 50.00 Porcentaje cargo por comisión de desembolso 0.00
3-OCT-26 Cuota No.3 de 6 50.00 0.00 50.00 0.00
"""


def statement_text(acct="1111", card="1112", closing_crc="3,500.00", purchases_crc="3,300.00", sections=1):
    """Defaults add up: purchases 1000+2500-200=3300; closing = cash 3300 + interest 200 = 3500."""
    one = SECTION.format(acct=acct, card=card, closing_crc=closing_crc, purchases_crc=purchases_crc)
    if sections == 2:
        one += "\n" + SECTION.format(acct="2221", card="2222", closing_crc=closing_crc, purchases_crc=purchases_crc)
    return "BAC Credomatic estado de cuenta\n" + one


def make_pdf(text: str, font: str = "Helvetica") -> bytes:
    """A minimal one-page PDF whose extractable text is `text` (no extra deps).
    font="Courier" keeps columns lined up for layout-mode extraction."""
    lines = text.splitlines()
    def esc(s):
        return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)").encode("latin-1", "replace").decode("latin-1")
    content = "BT /F1 6 Tf 6 TL 20 780 Td\n" + "\n".join(f"({esc(l)}) '" for l in lines) + "\nET"
    objs = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(content.encode('latin-1', 'replace'))} >>\nstream\n{content}\nendstream",
        f"<< /Type /Font /Subtype /Type1 /BaseFont /{font} /Encoding /WinAnsiEncoding >>",
    ]
    out = b"%PDF-1.4\n"
    offsets = []
    for i, o in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n{o}\nendobj\n".encode("latin-1", "replace")
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF".encode()
    return out


# Synthetic DAVIbank statement (fake name/numbers). Adds up: 1,000 + 2,500 - 200 = 3,300
# purchases; 10,000 - 500 payment + 3,300 + 700 interest = 13,500 pay-in-full.
DAVI_TEXT = """DAVIbank (Costa Rica) S.A., Cédula Juridica 3-101-046536, Visa
Número de Cuenta ************1111
Dueño de  cuenta JANE
Fecha de corte 17/09/2026
Fecha límite para el pago de contado 12/10/2026
Fecha límite del pago mínimo: 12/10/2026
Límite de crédito 5,000.00
Saldo disponible 0.00
Mes y año del estado de cuenta: 09/2026
12/10/2026 Total pago mínimo 1,000.00 0.00 0.00 700.00 300.00 0 0.00
Saldo anterior 10,000.00 0.00
Pagos recibidos -500.00 -0.00
Total pago mínimo 1,000.00 5.00  Total pago de contado 13,500.00 40.00
Saldo anterior (17/08/2026) 9,000.00 1,000.00 0.00 0.00
Detalle de pagos del período
29/08/2026 SEL - Pago de la Cuenta de Débito (-500.00) (400.00) (100.00)
Total pagos recibidos: 400.00 100.00 0.00 0.00
Detalle de compras del período
Tarjeta: ************1112 JANE DOE
19/08/2026 UBER RIDES SAN JOSE / CR 1,000.00
20/08/2026 TIENDA UNO SANTA ANA / CR 2,500.00
04/09/2026 TIENDA UNO SANTA ANA / CR (200.00)
22/08/2026 STREAMING SUBSCR STREAM.COM / US 40.00
Total compras del período (17/08/2026 al 18/09/2026) 3,300.00 40.00
Total por concepto otros cargos 0.00 0.00
Total por concepto Productos y Servicios de Elección Voluntaria 0.00 0.00
Total por conceptos de intereses 700.00 0.00
TASA NOMINAL ANUAL TASA INTERES TOTAL
MONEDA LOCAL 36.46% 36.46% 36.48% 38.46%
MONEDA DOLARES 30.09% 30.09% 30.11% 32.09%
"""


# Synthetic Banco de Costa Rica (BCR) statement (fake name/numbers), in the order pypdf
# extracts the real layout. Adds up: 10,000 - 1,000 payment + 3,000 purchases + 300 interest
# = 12,300 closing balance = 50,000 limit - 37,700 available.
BCR_TEXT = """1
ESTADO DE CUENTA DE LA TARJETA PRINCIPAL
Fecha límite Pago Contado
Número de Cuenta
Dueño Cuenta
Fecha Corte
Límite Crédito
Saldo Disponible
Mes y Año de Estado de Cuenta
CR00000000000000001111
JANE DOE
21/11/26
05/12/26
60
50,000.00
/
06/11/2026
37,700.00
11 26
BANCO DE COSTA RICA, Cédula Jurídica 4-000-000019     VISA
Periodo Comprendido Del 07/10/26 Al 06/11/26
Nro. Tarjeta ****-****-****-9999
RESUMEN TARJETA CRÉDITO
Total Pago de Contado21/11/26
05/12/26 1,500.00 300.00 1,200.00
Total Pago Mínimo 0.00
Total Pago de ContadoTotal Pago Mínimo 1,500.00 12,250.00
MOVIMIENTOS DE LA TARJETA DE CRÉDITO
Total Saldo
Anterior
10,000.00
DETALLE DE PAGOS DEL PERIODO
21/10/26 PAGO CANAL DIGITAL 800.00 200.001,000.001234567
Total pagos recibidos 1,000.00 800.00 200.00
DETALLE COMPRAS DEL PERIODO
Fecha transacción Lugar / Moneda Monto en ColonesNro Referencia
02/11/26 SUPERMERCADO UNO SAN JOSE CR  /  188 2,500.0000000001
2
04/11/26 FARMACIA DOS CARTAGO CR  /  188 500.0000000002
Total de compras del periodo Del 07/10/26 Al 06/11/26 3,000.00
DETALLE DE INTERESES
Total por concepto de Intereses 300.00
Total por Concepto otros cargos 0.00
Total por concepto Productos y Servicios de Elección Voluntaria 0.00
Total cargos por gestión evidenciable de cobro 0.00
TASA NOMINAL
ANUAL
TASA INTERES TOTAL
ANUALIZADA
Moneda Local
3,000.00 300.00
32.50 34.5032.50 36.48
RESUMEN DEL ESTADO DE CUENTA TARJETA PRINCIPAL  ****-****-****-9999
Saldo A Favor
Avances Del Periodo
12,000.00 300.00 12,300.00
0.00
INFORMACION DE PLANES DE LEALTAD
BCR PLUS 10.00
Pago mínimo
"""


# A BAC debit / savings account statement (synthetic). Two colones accounts: the main one
# (with a VISA debit card) and a second one it sends money to. Amounts sit under the
# DÉBITOS or CRÉDITOS column - only their position tells them apart.
_HDR = f"{'NO. REFERENCIA':<17}{'FECHA':<9}{'CONCEPTO':<30}{'DÉBITOS':>15}{'CRÉDITOS':>15}"


def _mv(ref, day, concept, amount, credit=False):
    """One movement line, its amount right-aligned under DÉBITOS or CRÉDITOS."""
    left = f"{ref:<17}{day:<9}{concept:<30}"
    return left + (" " * 15 + f"{amount:>15}" if credit else f"{amount:>15}")


DEBIT_TEXT = "\n".join([
    "TEST PERSON                                Fecha de corte:",
    "                                           31/OCT/26",
    "Banco BAC San José SA",
    "Cuenta IBAN:   CR11 0102 0000 1111 2222 33",
    "Moneda:   COLONES",
    "CUADRO RESUMEN",
    "  DÉBITOS        CRÉDITOS        SALDOS",
    "TOTAL  MONTO  TOTAL  MONTO  SALDO PROMEDIO  SALDO ANTERIOR  SALDO A LA FECHA",
    "  5   60,500.00   1   200,000.00   90,000.00   10,000.00   149,500.00",
    "Estado de Cuenta:  ACTIVA    Marca:   VISA",
    _HDR,
    _mv("100100000", "SEP/29", "SUPER TEST ESCAZU", "2,500.00"),
    _mv("772900557", "OCT/15", "PAGO EMPRESA SALARIO", "200,000.00", credit=True),
    _mv("000076233", "OCT/16", "PAGO 411111******1111", "30,000.00"),
    _mv("406462073", "OCT/16", "TEF A : 111122223", "20,000.00"),
    _mv("958524697", "OCT/20", "SINPE MOVIL Almuerzo", "5,000.00"),
    _mv("102400000", "OCT/24", "CAFE PRUEBA", "3,000.00"),
    "ÚLTIMA LÍNEA        SALDO AL CORTE        149,500.00",
    "Cuenta IBAN:   CR44 0102 0000 1111 2222 34",
    "Moneda:   COLONES",
    "CUADRO RESUMEN",
    "TOTAL  MONTO  TOTAL  MONTO  SALDO PROMEDIO  SALDO ANTERIOR  SALDO A LA FECHA",
    "  0   .00   1   20,000.00   10,000.00   .00   20,000.00",
    "Estado de Cuenta:  ACTIVA    Marca:",
    _HDR,
    _mv("406462073", "OCT/16", "TEF DE: 111122223", "20,000.00", credit=True),
    "ÚLTIMA LÍNEA        SALDO AL CORTE        20,000.00",
])
