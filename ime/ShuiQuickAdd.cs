// Local-only selection helper; the input method binaries and settings are untouched.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

namespace ZoteroReaderTools {
  public static class Native {
    [DllImport("user32.dll", SetLastError=true)] public static extern bool RegisterHotKey(IntPtr h, int id, uint modifiers, uint key);
    [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr h, int id);
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int mode);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public UNION data; }
    [StructLayout(LayoutKind.Explicit)] public struct UNION { [FieldOffset(0)] public KEYBOARD key; [FieldOffset(0)] public MOUSE mouse; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBOARD { public ushort vk, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSE { public int x,y; public uint mouseData, flags, time; public UIntPtr extra; }
    public static void Copy() {
      var keys = new INPUT[4]; ushort[] values={0x11,0x43,0x43,0x11};
      for(int i=0;i<4;i++){keys[i].type=1; keys[i].data.key.vk=values[i];keys[i].data.key.flags=(uint)(i>=2?2:0);}
      if(SendInput(4,keys,Marshal.SizeOf(typeof(INPUT)))!=4) throw new InvalidOperationException("当前窗口不允许读取选区，请先复制词组再使用托盘中的剪贴板入口。");
    }
    public static bool RefreshDictionary() {
      if(Process.GetProcessesByName("MetasequoiaImeServer").Length==0)return false;
      // Shui can run elevated. Use its documented global maintenance shortcut
      // when Windows refuses the ordinary settings cache message (UIPI).
      var keys=new INPUT[8];ushort[] values={0x11,0x12,0x10,0x43,0x43,0x10,0x12,0x11};
      for(int i=0;i<8;i++){keys[i].type=1;keys[i].data.key.vk=values[i];keys[i].data.key.flags=(uint)(i>=4?2:0);}
      return SendInput(8,keys,Marshal.SizeOf(typeof(INPUT)))==8;
    }
  }
  public class HotkeyWindow : NativeWindow, IDisposable {
    public Action Trigger;
    public HotkeyWindow() {
      CreateHandle(new CreateParams { Parent=new IntPtr(-3), Caption="ShuiQuickAddHotkey" });
      if(!Native.RegisterHotKey(Handle,1,0x4000|2,0x49)) throw new InvalidOperationException("Ctrl+I 已被占用，选词助手未启动；没有更改其他快捷键。");
    }
    protected override void WndProc(ref Message message) { if(message.Msg==0x312 && message.WParam.ToInt32()==1 && Trigger!=null) Trigger(); base.WndProc(ref message); }
    public void Dispose(){Native.UnregisterHotKey(Handle,1);DestroyHandle();}
  }
  public class Helper : ApplicationContext {
    public const string Shortcut="Ctrl+I";
    readonly string root;
    readonly Dictionary<string,object> settings;
    readonly NotifyIcon tray;
    readonly Control dispatch;
    readonly HotkeyWindow hotkey;
    Form dialog;
    bool capturing;
    bool savingEntry;
    string cacheRefresh="none";
    void Status(string phase) {
      var info=new Dictionary<string,object>{{"pid",Process.GetCurrentProcess().Id},{"hotkey",Shortcut},{"ready",true},{"phase",phase},{"cacheRefresh",cacheRefresh}};
      File.WriteAllText(Path.Combine(root,"status.json"),new JavaScriptSerializer().Serialize(info),Encoding.UTF8);
    }
    public Helper(string directory) {
      root=directory;
      settings=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(Path.Combine(root,"settings.json"),Encoding.UTF8));
      dispatch=new Control();var handle=dispatch.Handle;
      hotkey=new HotkeyWindow();hotkey.Trigger=()=>dispatch.BeginInvoke(new Action(()=>Capture(false)));
      var menu=new ContextMenuStrip();
      menu.Items.Add("从已复制的词组添加…",null,(s,e)=>Capture(true));
      menu.Items.Add("使用说明",null,(s,e)=>MessageBox.Show("选中汉字词组或英文单词，按 "+Shortcut+"，核对拼音后回车入库。\n\n没有文字层的扫描图不能直接选词；先 OCR。\n已有词条不覆盖。候选未刷新时可使用水杉的清缓存快捷键 Ctrl+Alt+Shift+C。\n\n本工具不联网、不记录输入历史。", "水杉选词入库"));
      menu.Items.Add("打开备份目录",null,(s,e)=>Process.Start("explorer.exe",Path.Combine(root,"state","backups")));
      menu.Items.Add(new ToolStripSeparator());
      menu.Items.Add("退出选词助手",null,(s,e)=>{if(savingEntry){tray.ShowBalloonTip(2500,"正在保存","请保存完成后再退出。",ToolTipIcon.Info);return;}ExitThread();});
      tray=new NotifyIcon { Icon=SystemIcons.Information,Text="水杉选词入库 · "+Shortcut,ContextMenuStrip=menu,Visible=true };
      tray.DoubleClick+=(s,e)=>Capture(true);
      Status("ready");
    }
    public async Task<Dictionary<string,object>> Backend(string command, Dictionary<string,object> payload) {
      return await Task.Run(()=>{
        var start=new ProcessStartInfo { FileName=(string)settings["python"],Arguments=Quote(Path.Combine(root,"quick_add.py"))+" "+command+" --data-dir "+Quote((string)settings["dataDirectory"])+" --dictionary-dir "+Quote((string)settings["dictionaryDirectory"])+" --state-dir "+Quote(Path.Combine(root,"state")),UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,WorkingDirectory=root };
        start.EnvironmentVariables["PYTHONIOENCODING"]="utf-8";
        using(var process=Process.Start(start)) {
          byte[] bytes=Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(payload));
          process.StandardInput.BaseStream.Write(bytes,0,bytes.Length);process.StandardInput.Close();
          var output=process.StandardOutput.ReadToEndAsync();var error=process.StandardError.ReadToEndAsync();
          if(!process.WaitForExit(15000)){process.Kill();throw new InvalidOperationException("词库正忙，请稍后重试；没有自动重复提交。");}
          Task.WaitAll(output,error);
          return new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(output.Result);
        }
      });
    }
    static string Quote(string value){return "\""+value.Replace("\"", "")+"\"";}
    static DataObject ClipboardSnapshot() {
      IDataObject original=Clipboard.GetDataObject();var copy=new DataObject();
      if(original==null)return copy;
      foreach(string format in original.GetFormats(false)) {
        object data=original.GetData(format,false);
        var bitmap=data as Image;if(bitmap!=null)data=bitmap.Clone();
        var stream=data as MemoryStream;if(stream!=null)data=new MemoryStream(stream.ToArray());
        if(data!=null)copy.SetData(format,false,data);
      }
      return copy;
    }
    async Task<string> Selection() {
      IntPtr foreground=Native.GetForegroundWindow();
      for(int attempt=0;attempt<100;attempt++) {
        if((Native.GetAsyncKeyState(0x10)&0x8000)==0 && (Native.GetAsyncKeyState(0x11)&0x8000)==0 && (Native.GetAsyncKeyState(0x12)&0x8000)==0)break;
        await Task.Delay(15);
      }
      // Only the explicitly focused selection is requested, never the whole document.
      try {
        var focus=AutomationElement.FocusedElement;
        if(focus!=null && focus.Current.IsPassword)throw new InvalidOperationException("密码框不支持选词入库。");
        object value;
        if(focus!=null && focus.TryGetCurrentPattern(TextPattern.Pattern,out value)) {
          var ranges=((TextPattern)value).GetSelection();
          if(ranges.Length==1) {string selection=ranges[0].GetText(161);if(!String.IsNullOrWhiteSpace(selection))return selection;}
        }
      } catch(InvalidOperationException error) { if(error.Message.Contains("密码框"))throw; }
      catch(ElementNotAvailableException) {} catch(COMException) {}
      if(Native.GetForegroundWindow()!=foreground)throw new InvalidOperationException("窗口焦点已变化，请重新选择词组。");
      DataObject old=ClipboardSnapshot();uint before=Native.GetClipboardSequenceNumber(),captured=before;
      try {
        Native.Copy();
        for(int i=0;i<30;i++){await Task.Delay(35);captured=Native.GetClipboardSequenceNumber();if(captured!=before)break;}
        if(captured==before)throw new InvalidOperationException("未读到选区。请选中文字后重试，或复制后使用托盘入口。");
        if(!Clipboard.ContainsText(TextDataFormat.UnicodeText))throw new InvalidOperationException("选区没有可用文字。");
        return Clipboard.GetText(TextDataFormat.UnicodeText);
      } finally {
        // Do not overwrite a newer clipboard change made by the user/another app.
        if(captured!=before && Native.GetClipboardSequenceNumber()==captured)Clipboard.SetDataObject(old,true);
      }
    }
    async void Capture(bool fromClipboard) {
      if(dialog!=null && !dialog.IsDisposed){dialog.Activate();return;}
      if(capturing)return;capturing=true;
      try {
        Status("reading-selection");
        string word=fromClipboard?Clipboard.GetText(TextDataFormat.UnicodeText):await Selection();
        Status("previewing");
        var result=await Backend("preview",new Dictionary<string,object>{{"word",word}});
        if(!Convert.ToBoolean(result["ok"]))throw new InvalidOperationException((string)result["message"]);
        ShowEntry(result);
      } catch(Exception error) { Status("selection-or-preview-failed");tray.ShowBalloonTip(4500,"未添加词条",error.Message,ToolTipIcon.Info); }
      finally {capturing=false;}
    }
    void ShowEntry(Dictionary<string,object> preview) {
      Status("confirmation");
      dialog=new Form { Text="水杉 · 选词入库",ClientSize=new Size(440,245),FormBorderStyle=FormBorderStyle.FixedDialog,MaximizeBox=false,MinimizeBox=false,StartPosition=FormStartPosition.CenterScreen,TopMost=true,Font=new Font("Microsoft YaHei UI",10),BackColor=Color.FromArgb(250,250,248),AutoScaleMode=AutoScaleMode.Dpi };
      var label=new Label { Text="词组",Left=20,Top=18,Width=390,Height=24 };
      var word=new TextBox { Text=(string)preview["word"],Left=20,Top=45,Width=400,MaxLength=64,ReadOnly=true,TabStop=false };
      bool chinese=(string)preview["kind"]=="pinyin";
      var codeLabel=new Label { Text=chinese?"全拼（可修改，以空格或单引号分隔）":"英文单词／缩写，保留原有大小写",Left=20,Top=85,Width=400,Height=24 };
      var code=new TextBox { Text=(string)preview["pinyin"],Left=20,Top=112,Width=400,MaxLength=255,Enabled=chinese };
      var status=new Label { Text="仅在本机入库 · 已有词条不覆盖 · 回车确认",Left=20,Top=152,Width=400,Height=36,ForeColor=Color.FromArgb(75,82,91) };
      var add=new Button { Text="添加到词库",Left=200,Top=195,Width=120,Height=32 };
      var cancel=new Button { Text="取消",Left=330,Top=195,Width=90,Height=32,DialogResult=DialogResult.Cancel };
      dialog.Controls.AddRange(new Control[]{label,word,codeLabel,code,status,add,cancel});dialog.AcceptButton=add;dialog.CancelButton=cancel;
      add.Click+=async(s,e)=>{
        savingEntry=true;add.Enabled=false;cancel.Enabled=false;status.Text="正在保存…";Status("saving");
        try {
          var result=await Backend("add",new Dictionary<string,object>{{"word",word.Text},{"pinyin",code.Text}});
          if(!Convert.ToBoolean(result["ok"]))throw new InvalidOperationException((string)result["message"]);
          string message=(string)result["status"]=="exists"?"词条已存在，已保留原有权重和内容。":"词条已添加到水杉，个人词条记录已保存。";
          bool cacheNotified=Convert.ToBoolean(result["cacheNotified"]);
          savingEntry=false;dialog.Close();
          cacheRefresh=cacheNotified?"native-message":Native.RefreshDictionary()?"shortcut-requested":"manual-refresh-needed";
          if(cacheRefresh=="manual-refresh-needed")message+=" 候选未更新时，按 Ctrl+Alt+Shift+C 清缓存。";
          Status("saved");tray.ShowBalloonTip(4000,"水杉选词入库",message,ToolTipIcon.Info);
        } catch(Exception error){savingEntry=false;Status("save-failed");status.Text=error.Message;add.Enabled=true;cancel.Enabled=true;}
      };
      dialog.FormClosing+=(s,e)=>{if(savingEntry)e.Cancel=true;};
      dialog.FormClosed+=(s,e)=>{dialog.Dispose();dialog=null;};
      dialog.Show();Native.ShowWindow(dialog.Handle,9);Native.SetForegroundWindow(dialog.Handle);
      if(chinese)code.Focus();else add.Focus();
    }
    protected override void ExitThreadCore(){hotkey.Dispose();tray.Visible=false;tray.Dispose();dispatch.Dispose();base.ExitThreadCore();}
  }
  public static class Program {
    [STAThread] public static void Main(){
      bool first;using(var mutex=new Mutex(true,"Local\\ZoteroShuiQuickAdd-v1",out first)){
        if(!first)return;
        try{Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);Application.Run(new Helper(AppDomain.CurrentDomain.BaseDirectory));}
        catch(Exception error){MessageBox.Show(error.Message,"水杉选词入库",MessageBoxButtons.OK,MessageBoxIcon.Information);}
      }
    }
  }
}
