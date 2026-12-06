// Standalone synthetic text-selection target for the Windows hotkey acceptance.
using System;
using System.Drawing;
using System.Windows.Forms;
using System.Runtime.InteropServices;
class ShuiSelectionFixture {
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h,int mode);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [STAThread] static void Main() {
    Application.EnableVisualStyles();
    var form=new Form{Text="Shui selected text fixture",ClientSize=new Size(520,130),StartPosition=FormStartPosition.CenterScreen};
    var box=new TextBox{Text="水杉选词快捷验收",Dock=DockStyle.Fill,Multiline=true,Font=new Font("Microsoft YaHei UI",18)};
    form.Controls.Add(box);
    form.Shown+=(s,e)=>{ShowWindow(form.Handle,9);SetForegroundWindow(form.Handle);box.Focus();box.SelectAll();};
    Application.Run(form);
  }
}
