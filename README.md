# San Telmo, de noche

Una calle de San Telmo con lluvia, de noche, donde cada luz se prende y se apaga. Está hecha a partir de imágenes generadas con Gemini (la foto base, versiones con una luz apagada cada una, un mapa de normales y uno de profundidad), al estilo de la escena de Tokio de KanaWorks_AI.

**Verla:** https://nachoiannella.github.io/san-telmo-luces/

## Qué se puede hacer
- Prender y apagar los faroles de la pared, la lámpara colgante, el farol de la esquina, la librería, las ventanas, el farolito del balcón y los faroles del fondo, cada uno con su intensidad.
- Sumar luces propias, moverlas y ver cómo iluminan el piso mojado.
- Cambiar lluvia, niebla y viento, y pasar de modo foto a cámara de seguridad.
- Prender el sonido: lluvia y viento que siguen a los controles, y una música ambiente suave, todo generado en el navegador.
- Grabar 8 segundos de video.

## Cómo está hecha
- `preprocess/preprocess.py` separa cada luz: trabaja en espacio lineal, alinea cada imagen con correlación de fase, corrige la ganancia, resta base menos apagada, limpia ruido y comprime el rango con Reinhard reversible. También calibra la profundidad contra el plano del piso y calcula cómo cada luz ilumina paredes y piso.
- `web/` es la escena en three.js (WebGPURenderer con TSL y fallback automático a WebGL 2), armada con Vite y TypeScript. Si no hay GPU, hay una versión simple en 2D.

`imagenes_gemini/10_off_farolito_arcos.jpeg` apaga el mismo farolito que `08`, así que el preproceso usa solo la 08.

## Correrla en tu máquina
```
cd web
npm install
npm run dev
```

Para regenerar las capas desde las imágenes:
```
cd web
python3 ../preprocess/preprocess.py ../imagenes_gemini public/escena
```
