import 'react-native-gesture-handler';
import { View } from 'react-native';
import { useFonts, Domine_400Regular, Domine_700Bold } from '@expo-google-fonts/domine';
import AppNavigator from './src/navigation/AppNavigator';

export default function App() {
  const [fontsLoaded, fontError] = useFonts({ Domine_400Regular, Domine_700Bold });

  // Show splash while fonts load; proceed anyway if they fail (web fonts can time out)
  if (!fontsLoaded && !fontError) return <View style={{ flex: 1, backgroundColor: '#1E1B4B' }} />;

  return <AppNavigator />;
}
