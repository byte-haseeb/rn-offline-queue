// Minimal screen showing the queue in a React Native app.
// In a real app, call queue.setOnline() from NetInfo and pass MMKV as storage.
import { useEffect, useMemo } from "react";
import { FlatList, Pressable, SafeAreaView, Text, View } from "react-native";
import { MemoryStorage, OfflineQueue, fetchSender, useOfflineQueue } from "../src";

export default function App() {
  const queue = useMemo(
    () => new OfflineQueue({ storage: new MemoryStorage(), send: fetchSender() }),
    [],
  );
  const { online, pending, failed } = useOfflineQueue(queue);

  useEffect(() => {
    void queue.load();
  }, [queue]);

  return (
    <SafeAreaView style={{ flex: 1, padding: 16 }}>
      <Text style={{ fontSize: 20, fontWeight: "600" }}>{online ? "Online" : "Offline"}</Text>

      <View style={{ flexDirection: "row", gap: 12, marginVertical: 12 }}>
        <Pressable onPress={() => void queue.setOnline(!online)}>
          <Text>Toggle network</Text>
        </Pressable>
        <Pressable
          onPress={() =>
            void queue.enqueue({ url: "https://example.com/api/notes", method: "POST", body: { text: "Hello" } })
          }
        >
          <Text>Add note</Text>
        </Pressable>
      </View>

      <Text>
        Waiting to send: {pending.length} · Failed: {failed.length}
      </Text>

      <FlatList
        data={pending}
        keyExtractor={(r) => r.id}
        renderItem={({ item }) => (
          <Text>
            {item.method} {item.url} (attempt {item.attempts + 1})
          </Text>
        )}
      />
    </SafeAreaView>
  );
}
