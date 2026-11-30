import { useState } from "react";
import { Modal, View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, ScrollView, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { closeCashOrder } from "../lib/api";
import { cashChange, cashSuggestions, money, padPress } from "../lib/cashChange";

interface Props {
  deviceToken: string;
  orderId: string;
  customerName: string | null;
  /** What the customer owes in cash (total minus anything already taken off). */
  dueCents: number;
  onClose: () => void;
  onPaid: (givenCents: number, changeCents: number) => void;
}

const PAD = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0", "back"];

/**
 * The Paid in cash screen: tap the cash the customer handed over (or type
 * it like a till), see the change in big numbers, then confirm. The cash
 * given and the change are saved on the order (migration 054).
 */
export function CashTenderModal({ deviceToken, orderId, customerName, dueCents, onClose, onPaid }: Props) {
  const insets = useSafeAreaInsets();
  // Side by side on a tablet; on a phone (or a tablet held upright and
  // narrow) the change goes on top of the number pad so nothing is cut off.
  const { width, height } = useWindowDimensions();
  const narrow = width < 640;
  const [given, setGiven] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { changeCents, shortCents } = cashChange(dueCents, given);
  const enough = given > 0 && shortCents === 0;

  async function confirm() {
    if (!enough || saving) return;
    setSaving(true);
    setError(null);
    const result = await closeCashOrder(deviceToken, orderId, "paid", given);
    setSaving(false);
    if (!result.success) {
      setError(result.error || "Couldn't save that. Try again.");
      return;
    }
    onPaid(given, changeCents);
  }

  return (
    <Modal visible animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={[styles.sheet, { paddingBottom: 22 + insets.bottom, maxHeight: height - insets.top - 12 }]}>
          <ScrollView bounces={false} keyboardShouldPersistTaps="handled">
          <Text style={styles.title}>Paid in cash{customerName ? ` · ${customerName}` : ""}</Text>
          <View style={styles.dueRow}>
            <Text style={styles.dueLabel}>Due</Text>
            <Text style={styles.dueAmount}>{money(dueCents)}</Text>
          </View>

          <Text style={styles.label}>Cash given</Text>
          <View style={styles.quickRow}>
            {cashSuggestions(dueCents).map((s) => (
              <TouchableOpacity
                key={s.label}
                style={[styles.quick, given === s.cents && styles.quickOn]}
                onPress={() => { setGiven(s.cents); setError(null); }}
                accessibilityLabel={s.label === "Exact" ? `Exact, ${money(s.cents)}` : s.label}
              >
                <Text style={[styles.quickText, given === s.cents && styles.quickTextOn]}>{s.label}</Text>
              </TouchableOpacity>
            ))}
          </View>

          <View style={[styles.body, narrow && styles.bodyNarrow]}>
            <View style={[styles.result, narrow && styles.resultNarrow]}>
              <View style={narrow ? styles.resultHalf : undefined}>
                <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.givenText, narrow && styles.givenTextNarrow]}>{money(given)}</Text>
                <Text style={styles.givenHint}>given</Text>
              </View>
              <View style={narrow ? styles.resultHalf : undefined}>
                {given === 0 ? (
                  <Text style={styles.prompt}>Tap a bill or type the amount</Text>
                ) : enough ? (
                  <>
                    <Text style={styles.changeLabel}>Change</Text>
                    <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.changeAmount, narrow && styles.changeAmountNarrow]} accessibilityLiveRegion="polite">{money(changeCents)}</Text>
                  </>
                ) : (
                  <>
                    <Text style={styles.shortLabel}>Still owed</Text>
                    <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.shortAmount, narrow && styles.shortAmountNarrow]} accessibilityLiveRegion="polite">{money(shortCents)}</Text>
                  </>
                )}
              </View>
            </View>
            <View style={[styles.pad, narrow && styles.padNarrow]}>
              {PAD.map((k) => (
                <TouchableOpacity key={k} style={[styles.key, narrow && styles.keyNarrow]} onPress={() => { setGiven((g) => padPress(g, k)); setError(null); }} accessibilityLabel={k === "back" ? "Delete" : k}>
                  <Text style={styles.keyText}>{k === "back" ? "⌫" : k}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>

          {error && <Text style={styles.error}>{error}</Text>}
          <View style={styles.buttonRow}>
            <TouchableOpacity style={styles.cancelButton} onPress={onClose} disabled={saving}>
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.confirmButton, !enough && styles.confirmOff]} onPress={confirm} disabled={!enough || saving}>
              {saving ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.confirmText}>{enough ? (changeCents > 0 ? `Done, change ${money(changeCents)}` : "Done, no change") : "Enter the cash given"}</Text>
              )}
            </TouchableOpacity>
          </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.55)", justifyContent: "flex-end" },
  sheet: { backgroundColor: "#131C30", borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 22, borderWidth: 1, borderColor: "#25324A", borderBottomWidth: 0 },
  title: { color: "#fff", fontSize: 18, fontWeight: "700" },
  dueRow: { flexDirection: "row", alignItems: "baseline", gap: 10, marginTop: 10 },
  dueLabel: { color: "#8A93A6", fontSize: 15, fontWeight: "600" },
  dueAmount: { color: "#fff", fontSize: 34, fontWeight: "800" },
  label: { color: "#8A93A6", fontSize: 12.5, fontWeight: "600", marginTop: 14, marginBottom: 8 },
  quickRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  quick: { minWidth: 76, alignItems: "center", paddingVertical: 14, paddingHorizontal: 14, borderRadius: 12, borderWidth: 1, borderColor: "#25324A", backgroundColor: "#0B1220" },
  quickOn: { borderColor: "#22C55E", backgroundColor: "#0F2A1A" },
  quickText: { color: "#E5E9F0", fontSize: 18, fontWeight: "700" },
  quickTextOn: { color: "#4ADE80" },
  body: { flexDirection: "row-reverse", gap: 18, marginTop: 16, alignItems: "stretch" },
  bodyNarrow: { flexDirection: "column", gap: 12 },
  pad: { flexDirection: "row", flexWrap: "wrap", width: 270, gap: 8 },
  padNarrow: { width: "100%" },
  key: { width: 84, height: 56, alignItems: "center", justifyContent: "center", borderRadius: 10, backgroundColor: "#1B2740" },
  keyNarrow: { width: "31.5%", flexGrow: 1, height: 52 },
  keyText: { color: "#fff", fontSize: 22, fontWeight: "600" },
  result: { flex: 1, minWidth: 0, gap: 14, borderRadius: 14, backgroundColor: "#0B1220", borderWidth: 1, borderColor: "#25324A", padding: 16, justifyContent: "center" },
  resultNarrow: { flexGrow: 0, flexShrink: 0, flexBasis: "auto", flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12 },
  resultHalf: { flex: 1, minWidth: 0 },
  givenText: { color: "#fff", fontSize: 26, fontWeight: "700" },
  givenTextNarrow: { fontSize: 24 },
  givenHint: { color: "#8A93A6", fontSize: 13 },
  prompt: { color: "#8A93A6", fontSize: 15, marginTop: 4 },
  changeLabel: { color: "#4ADE80", fontSize: 15, fontWeight: "700", textTransform: "uppercase", letterSpacing: 1 },
  changeAmount: { color: "#4ADE80", fontSize: 54, fontWeight: "800" },
  changeAmountNarrow: { fontSize: 38 },
  shortLabel: { color: "#FBBF24", fontSize: 15, fontWeight: "700", textTransform: "uppercase", letterSpacing: 1 },
  shortAmount: { color: "#FBBF24", fontSize: 40, fontWeight: "800" },
  shortAmountNarrow: { fontSize: 32 },
  error: { color: "#F87171", fontSize: 13, marginTop: 12 },
  buttonRow: { flexDirection: "row", gap: 10, marginTop: 20 },
  cancelButton: { flex: 1, alignItems: "center", paddingVertical: 15, borderRadius: 10, borderWidth: 1, borderColor: "#25324A" },
  cancelText: { color: "#B8C0D0", fontWeight: "600", fontSize: 15 },
  confirmButton: { flex: 2, alignItems: "center", paddingVertical: 15, borderRadius: 10, backgroundColor: "#16A34A" },
  confirmOff: { backgroundColor: "#25324A" },
  confirmText: { color: "#fff", fontWeight: "700", fontSize: 16 },
});
