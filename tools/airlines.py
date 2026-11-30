"""FlightGear livery folder name -> airline ICAO code(s).

Keys are normalised (lower case, letters/digits only). A livery can serve several codes
(e.g. a mainline livery reused for its regional/express callsigns).
"""
import re

_RAW = {
    "Adria": "ADR", "Aegean": "AEE", "AerLingus": "EIN", "Aeroflot": "AFL", "AerolineasArgentinas": "ARG",
    "Aeromar": "TAO", "Aeromexico": "AMX", "AeroMexicoConnect": "SLI", "AeroUnion": "TNO",
    "AirAlgerie": "DAH", "AirArchipels": "RHL", "AirAsia": "AXM", "AirAsiaIndia": "IAD", "AirAsiaX": "XAX",
    "AirAstana": "KZR", "AirBaltic": "BTI", "AirBerlin": "BER", "AirBridgeCargo": "ABW",
    "AirCaledonie": "TPC", "AirCalin": "ACI", "AirCanada": "ACA", "AirCanadaExpress": "JZA",
    "AirCanadaRouge": "ROU", "AirCaraibes": "FWI", "AirChina": "CCA", "AirCorsica": "CCM",
    "AirDolomiti": "DLA", "AirEuropa": "AEA", "AirEuropaExpress": "AEA", "AirFrance": "AFR",
    "airHongkong": "AHK", "AirIndia": "AIC", "AirLoyaute": "RLA", "AirMadagascar": "MDG", "AirMalta": "AMC",
    "AirMauritius": "MAU", "AirMoldova": "MLD", "AirNauru": "RON", "AirNewZealand": "ANZ",
    "AirNiugini": "ANG", "AirSerbia": "ASL", "AirTahiti": "VTA", "AirTahitiNui": "THT", "Airtran": "TRS",
    "AirTransat": "TSC", "AirVanuatu": "AVN", "AlaskaAirlines": "ASA", "Alitalia": "AZA ITY",
    "AmazonAir": "ATN", "American": "AAL", "AmericanAirlines": "AAL", "AmericanEagle": "ENY PDT RPA",
    "Amerijet": "AJT", "ANA": "ANA", "AnadoluJet": "AJA", "ANAWings": "AKX", "Arik": "ARA",
    "Arkefly": "TFL", "ArkiaIsraeliAirlines": "AIZ", "Armavia": "RNV", "Asiana": "AAR", "ASL": "ABR",
    "AstraAirlines": "AZI", "ATI": "ATN", "AtlanticAirways": "FLI", "AugsburgAirways": "AUB",
    "Austrian": "AUA", "AustrianAirlines": "AUA", "Avianca": "AVA", "Azerbaijan": "AHY",
    "AzoresAirlines": "RZO", "AzulBrazilianAirlines": "AZU", "Belavia": "BRU", "BinterCaboVerde": "IBB",
    "BinterCanarias": "IBB", "Blue1": "BLF", "BlueAir": "BMS", "BlueIslands": "BCI", "BraathensRegional": "BRX",
    "BritishAirways": "BAW SHT", "BritishMidland": "BMA", "Brussels": "BEL", "BulAir": "LBY",
    "BulgariaAir": "LZB", "CamAir": "CRC", "CanaryFly": "CNF", "CargoLogicAir": "CLU", "Cargolux": "CLX",
    "CargoluxItalia": "ICV", "Carpatair": "KRP", "Cathay": "CPA", "CathayPacific": "CPA", "Cebu": "CEB",
    "ChinaAirlines": "CAL", "ChinaEastern": "CES", "ChinaExpress": "HXA", "ChinaSouthern": "CSN",
    "Comair": "CAW", "Condor": "CFG", "ContactAir": "KIS", "CopaAirlines": "CMP", "Corendon": "CAI CND",
    "Corsair": "CRL", "Croatia": "CTN", "CSA": "CSA", "Cyprus": "CYP", "Delta": "DAL",
    "DeltaConnection": "SKW EDV", "Detur": "TFL", "DHL": "DHK DHX BCS", "DirectFlight": "DCT",
    "EasternAirways": "EZE", "EasyJet": "EZY EJU EZS", "ECAir": "ECC", "Edelweiss": "EDW",
    "Egyptair": "MSR", "ELAL": "ELY", "Ellinair": "ELB", "Emirates": "UAE", "Ethiopian": "ETH",
    "Etihad": "ETD", "EtihadAirways": "ETD", "EtihadRegional": "DRA", "EuroAtlantic": "MMZ",
    "Eurowings": "EWG EWE", "EvaAir": "EVA", "FedEx": "FDX", "FijiAirways": "FJI", "Finnair": "FIN",
    "FlyBe": "BEE", "FlyDubai": "FDB", "Frenchbee": "FBU", "Garuda": "GIA", "GarudaIndonesia": "GIA",
    "Germania": "GMI", "GOL": "GLO", "GulfAir": "GFA", "Hainan": "CHH", "Hawaiian": "HAL",
    "Hebridean": "HBR", "Helvetic": "OAW", "Hop": "HOP", "Iberia": "IBE", "IberiaExpress": "IBS",
    "IberiaRegional": "ANE", "IbexAirlines": "IBX", "Icelandair": "ICE", "IcelandAirCargo": "ICE",
    "IranAir": "IRA", "IraqiAirways": "IAW", "IsrairAirlines": "ISR", "JAL": "JAL", "Jambojet": "JMA",
    "Jet2": "EXS", "JetAirways": "JAI", "JetBlue": "JBU", "Jetstar": "JST", "KenyaAirways": "KQA",
    "KLM": "KLM", "KLMBXA": "KLC", "Korean": "KAL", "KoreanAir": "KAL", "Kuwait": "KAC",
    "KuwaitAirways": "KAC", "LanChile": "LAN", "LATAM": "LAN TAM LPE", "LionAir": "LNI", "LoganAir": "LOG",
    "LOT": "LOT", "LOTNordica": "LOT", "Lufthansa": "DLH", "LufthansaCargo": "GEC", "LufthansaCityline": "CLH",
    "Luxair": "LGL", "MaerskAir": "DAN", "Malaysia": "MAS", "MalaysiaAirlines": "MAS", "Malev": "MAH",
    "Malmo": "SCW", "MandarinAirlines": "MDA", "Martinair": "MPH", "MasAir": "MAA", "MEA": "MEA",
    "Meridiana": "ISS", "MNGCargo": "MNB", "Monarch": "MON", "Montenegro": "MGX", "MontenegroAirlines": "MGX",
    "Nordavia": "NOV", "Nordica": "EST", "NordStar": "TYA", "NorthernAirCargo": "NAC",
    "Norwegian": "NAX NOZ NSZ IBK", "NouvelAir": "LBT", "Olympic": "OAL", "OmanAir": "OMA", "OnurAir": "OHY",
    "Peach": "APJ", "Pegasus": "PGT", "Peoples": "PEV", "Philippines": "PAL", "PIA": "PIA", "Pobeda": "PBD",
    "PolarAirCargo": "PAC", "Qantas": "QFA", "QantasLink": "QLK", "Qatar": "QTR", "QatarAirways": "QTR",
    "QatarAirwaysCargo": "QTR", "RegionalExpress": "RXA", "Rossiya": "SDM", "RoyalAirMaroc": "RAM",
    "RoyalBrunei": "RBA", "RoyalJordanian": "RJA", "RusLine": "RLU", "Rwandair": "RWD", "Ryanair": "RYR RUK",
    "SAS": "SAS", "SATA": "SAT", "Saudia": "SVA", "SBA": "SBA", "Scandinavian": "SAS",
    "ScandinavianAirlines": "SAS", "Scoot": "TGW", "Siberian": "SBI", "SilkAir": "SLK", "Singapore": "SIA",
    "SingaporeAirlines": "SIA", "SkyExpress": "SEH", "SkyLeaseCargo": "KYE", "SkyUp": "SQP",
    "SmartWings": "TVS", "SolaseedAir": "SNJ", "SouthAfrican": "SAA", "SouthAfricanAirways": "SAA",
    "SouthernAir": "SOO", "SouthWestAirlines": "SWA", "Spanair": "JKK", "Srilankan": "ALK", "StarPeru": "SRU",
    "SunExpress": "SXS", "SwissAir": "SWR", "Swiss": "SWR", "SyrianAir": "SYR", "TACV": "TCV", "TAP": "TAP",
    "Tarom": "ROT", "TasmanCargo": "TMN", "Thai": "THA", "ThomasCook": "TCX", "TigerAirways": "TGW",
    "Transaero": "TSO", "Transavia": "TRA TVF", "TransStatesAirlines": "LOF", "TravelService": "TVS",
    "Tuifly": "TUI TOM JAF", "Tunisair": "TAR", "TunisAirExpress": "LBT", "Turkish": "THY",
    "TurkishAirlines": "THY", "Turkmenistan": "TUA", "Ukraine": "AUI", "UkraineIntl": "AUI", "UNIAir": "UIA",
    "United": "UAL", "UnitedAirlines": "UAL", "UnitedAlirlines": "UAL", "UnitedAlirlinesNew": "UAL",
    "UPS": "UPS", "UsAirways": "AWE", "UTair": "UTA", "UralAirlines": "SVR", "UzbekistanAirways": "UZB",
    "VietnamAirlines": "HVN", "VirginAtlantic": "VIR", "VirginAustralia": "VOZ", "VLMAirlines": "VLM",
    "Volotea": "VOE", "Vueling": "VLG", "WesternGlobal": "WGN", "WestJet": "WJA", "Wideroe": "WIF",
    "Windrose": "WRC", "WindroseAirlines": "WRC", "Wizz": "WZZ WMT WUK", "WizzAir": "WZZ WMT WUK",
    "WowAir": "WOW", "Yemenia": "IYE", "YukonAirNorth": "ANT", "Dragonair": "HDA", "AirPost": "FPO",
    "BlueLine": "BLE", "NoRRA": "NOR", "SunAir": "SIN", "Airest": "AEG", "Aviolet": "SBO",
    "AsianExpress": "AXF", "IcelandAir": "ICE", "TunisAir": "TAR", "AeroMexico": "AMX", "EgyptAir": "MSR",
    "Flybe": "BEE", "Loganair": "LOG", "Tap": "TAP", "Westjet": "WJA", "JetStar": "JST", "USAirways": "AWE",
    "LuxAir": "LGL", "Hop!": "HOP", "ACT-Cargo": "RUN", "AviaTraffic": "AVJ", "TMA-cargo": "TMA",
    "UP": "ELY",
}


def norm(name):
    return re.sub(r"[^a-z0-9]", "", name.lower())


LIVERY_CODES = {}
for k, v in _RAW.items():
    LIVERY_CODES[norm(k)] = v.split()


def codes_for(livery_folder):
    return LIVERY_CODES.get(norm(livery_folder), [])
